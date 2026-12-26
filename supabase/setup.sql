-- Reserveme database setup.
-- Paste this whole file into the Supabase SQL editor and run it.
-- It is safe to run again after an update: it keeps existing data.
--
-- How access works
--   * Tables live in the "app" schema, which the web API does not expose,
--     and the web roles have no privileges on them.
--   * The browser can call only three functions in "public". Each one takes
--     the household key, or creates a household.
--   * Only a hash of each household key is stored.

begin;

create schema if not exists app;
create schema if not exists extensions;
create extension if not exists btree_gist with schema extensions;
revoke all on schema app from public;

-- ---------------------------------------------------------------- tables

create table if not exists app.households (
  id bigint generated always as identity primary key,
  key_hash bytea not null unique,
  created_at timestamptz not null default now()
);

create table if not exists app.people (
  id bigint generated always as identity primary key,
  household_id bigint not null references app.households on delete cascade,
  name text not null check (char_length(name) between 1 and 24)
);
create unique index if not exists people_name on app.people (household_id, lower(name));

create table if not exists app.bathrooms (
  id bigint generated always as identity primary key,
  household_id bigint not null references app.households on delete cascade,
  name text not null check (char_length(name) between 1 and 24),
  -- who is in there now
  visit_id bigint,
  visit_person bigint references app.people,
  visit_until timestamptz,
  visit_door text not null default 'private' check (visit_door in ('private', 'knock', 'open')),
  visit_reservation bigint,
  -- when it last became vacant, and whose turn it is
  free_since timestamptz not null,
  up_entry bigint,
  up_at timestamptz,
  settled_at timestamptz not null
);
create index if not exists bathrooms_household on app.bathrooms (household_id);
create sequence if not exists app.visit_ids;

create table if not exists app.line (
  id bigint generated always as identity primary key,
  bathroom_id bigint not null references app.bathrooms on delete cascade,
  person_id bigint not null references app.people on delete cascade,
  minutes int not null check (minutes in (2, 5, 10, 15)),
  joined_at timestamptz not null,
  unique (bathroom_id, person_id)
);

create table if not exists app.reservations (
  id bigint generated always as identity primary key,
  bathroom_id bigint not null references app.bathrooms on delete cascade,
  person_id bigint not null references app.people on delete cascade,
  during tstzrange not null check (not isempty(during)),
  door text not null default 'private' check (door in ('private', 'knock', 'open')),
  status text not null default 'waiting' check (status in ('waiting', 'in', 'done', 'lost')),
  constraint reservations_no_overlap exclude using gist (bathroom_id with =, during with &&)
    where (status in ('waiting', 'in'))
);

-- Knocks on a bathroom in use. They last only as long as the visit.
create table if not exists app.knocks (
  id bigint generated always as identity primary key,
  bathroom_id bigint not null references app.bathrooms on delete cascade,
  person_id bigint not null references app.people on delete cascade,
  knocked_at timestamptz not null,
  reply text check (reply in ('come_in', 'wait')),
  replied_at timestamptz,
  unique (bathroom_id, person_id)
);

create table if not exists app.household_creations (
  at timestamptz not null,
  ip_hash text not null
);

alter table app.households enable row level security;
alter table app.people enable row level security;
alter table app.bathrooms enable row level security;
alter table app.line enable row level security;
alter table app.reservations enable row level security;
alter table app.knocks enable row level security;
alter table app.household_creations enable row level security;
revoke all on all tables in schema app from public, anon, authenticated;
revoke all on all sequences in schema app from public, anon, authenticated;

-- --------------------------------------------------------------- helpers

-- One place to read the clock, so tests can control it.
create or replace function app.clock() returns timestamptz
language sql volatile set search_path = '' as $$ select clock_timestamp() $$;

-- How long someone has to check in, take their turn, or add time.
create or replace function app.grace() returns interval
language sql immutable set search_path = '' as $$ select interval '2 minutes' $$;

create or replace function app.ms(t timestamptz) returns bigint
language sql immutable set search_path = '' as $$ select (extract(epoch from t) * 1000)::bigint $$;

create or replace function app.hash_key(p_key text) returns bytea
language sql immutable set search_path = '' as $$
  select sha256(convert_to(regexp_replace(upper(coalesce(p_key, '')), '[^A-Z0-9]', '', 'g'), 'UTF8'))
$$;

create or replace function app.clean_name(p text) returns text
language plpgsql immutable set search_path = '' as $$
declare n text := btrim(regexp_replace(coalesce(p, ''), '\s+', ' ', 'g'));
begin
  if char_length(n) not between 1 and 24 then raise exception 'bad_name'; end if;
  return n;
end $$;

-- Finds the household and makes changes to it run one at a time.
create or replace function app.open_household(p_key text) returns bigint
language plpgsql set search_path = '' as $$
declare hid bigint;
begin
  select id into hid from app.households where key_hash = app.hash_key(p_key);
  if hid is null then raise exception 'no_household'; end if;
  perform pg_advisory_xact_lock(hid);
  return hid;
end $$;

create or replace function app.person(hid bigint, p_name text) returns bigint
language plpgsql set search_path = '' as $$
declare n text := app.clean_name(p_name); pid bigint;
begin
  select id into pid from app.people where household_id = hid and lower(name) = lower(n);
  if pid is null then
    if (select count(*) from app.people where household_id = hid) >= 30 then raise exception 'too_many'; end if;
    insert into app.people (household_id, name) values (hid, n) returning id into pid;
  end if;
  return pid;
end $$;

create or replace function app.end_visit(p_bath bigint, at timestamptz) returns void
language plpgsql set search_path = '' as $$
begin
  update app.reservations r
     set status = 'done',
         during = tstzrange(lower(r.during),
           greatest(least(upper(r.during), at), lower(r.during) + interval '1 minute'))
    from app.bathrooms b
   where b.id = p_bath and r.id = b.visit_reservation;
  delete from app.knocks where bathroom_id = p_bath;
  update app.bathrooms
     set visit_id = null, visit_person = null, visit_until = null, visit_reservation = null,
         visit_door = 'private', free_since = at, up_entry = null, up_at = null
   where id = p_bath;
end $$;

create or replace function app.start_visit(p_bath bigint, p_person bigint, p_until timestamptz,
                                           p_door text, p_reservation bigint) returns void
language sql set search_path = '' as $$
  update app.bathrooms
     set visit_id = nextval('app.visit_ids'), visit_person = p_person, visit_until = p_until,
         visit_door = p_door, visit_reservation = p_reservation, up_entry = null, up_at = null
   where id = p_bath
$$;

-- Applies every timeout that has passed since anyone last looked, in the
-- order it would have happened: signing people out, releasing reservations
-- nobody checked in for, and skipping people who missed their turn.
create or replace function app.settle(p_bath bigint, t timestamptz) returns void
language plpgsql set search_path = '' as $$
declare
  b app.bathrooms; r app.reservations; h app.line;
  up timestamptz; held timestamptz; g interval := app.grace();
begin
  loop
    select * into b from app.bathrooms where id = p_bath;
    if b.visit_id is not null then
      exit when b.visit_until + g > t;
      perform app.end_visit(p_bath, b.visit_until + g);
      continue;
    end if;

    select * into r from app.reservations
     where bathroom_id = p_bath and status = 'waiting' order by lower(during) limit 1;
    select * into h from app.line where bathroom_id = p_bath order by id limit 1;

    if h.id is not null then
      up := case when b.up_entry = h.id then b.up_at
                 else greatest(b.free_since, h.joined_at, b.settled_at) end;
      -- It is only their turn if they fit before the next reservation.
      if r.id is null or up + make_interval(mins => h.minutes) <= lower(r.during) then
        if up + g <= t then
          delete from app.line where id = h.id;
          update app.bathrooms set free_since = up + g, up_entry = null, up_at = null where id = p_bath;
          continue;
        end if;
        if b.up_entry is distinct from h.id then
          update app.bathrooms set up_entry = h.id, up_at = up where id = p_bath;
        end if;
        exit;
      end if;
    end if;

    if b.up_entry is not null then
      update app.bathrooms set up_entry = null, up_at = null where id = p_bath;
    end if;

    exit when r.id is null;
    held := greatest(lower(r.during), b.free_since);
    exit when held > t;
    if upper(r.during) <= held then
      update app.reservations set status = 'lost' where id = r.id;
    elsif held + g <= t then
      update app.reservations set status = 'lost' where id = r.id;
      update app.bathrooms set free_since = held + g where id = p_bath;
    else
      exit;
    end if;
  end loop;
end $$;

-- 'use', 'held', 'turn' or 'free'. Call app.settle first.
create or replace function app.status(p_bath bigint, t timestamptz) returns text
language sql stable set search_path = '' as $$
  select case
    when b.visit_id is not null then 'use'
    when exists (select 1 from app.reservations r where r.bathroom_id = b.id and r.status = 'waiting'
                  and lower(r.during) <= t) then 'held'
    when b.up_entry is not null then 'turn'
    else 'free' end
  from app.bathrooms b where b.id = p_bath
$$;

create or replace function app.state(hid bigint, t timestamptz) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'now', app.ms(t),
    'people', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name) order by p.id)
                          from app.people p where p.household_id = hid), '[]'),
    'bathrooms', coalesce((select jsonb_agg(jsonb_build_object(
        'id', b.id, 'name', b.name, 'status', app.status(b.id, t),
        'freeSince', app.ms(b.free_since),
        'visit', case when b.visit_id is null then null else jsonb_build_object(
            'id', b.visit_id, 'who', (select name from app.people where id = b.visit_person),
            'until', app.ms(b.visit_until), 'door', b.visit_door) end,
        'upAt', app.ms(b.up_at),
        'line', coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'who', p.name, 'minutes', l.minutes) order by l.id)
                            from app.line l join app.people p on p.id = l.person_id
                           where l.bathroom_id = b.id), '[]'),
        'knocks', coalesce((select jsonb_agg(jsonb_build_object('id', k.id, 'who', p.name, 'at', app.ms(k.knocked_at), 'reply', k.reply) order by k.knocked_at, k.id)
                              from app.knocks k join app.people p on p.id = k.person_id
                             where k.bathroom_id = b.id and greatest(k.knocked_at, k.replied_at) > t - interval '2 minutes'), '[]')) order by b.id)
      from app.bathrooms b where b.household_id = hid), '[]'),
    'reservations', coalesce((select jsonb_agg(jsonb_build_object(
        'id', r.id, 'bathroom', r.bathroom_id, 'who', p.name, 'start', app.ms(lower(r.during)),
        'end', app.ms(upper(r.during)), 'door', r.door, 'status', r.status) order by lower(r.during), r.id)
      from app.reservations r
      join app.bathrooms b on b.id = r.bathroom_id
      join app.people p on p.id = r.person_id
     where b.household_id = hid and upper(r.during) > t - interval '1 day'), '[]'))
$$;

-- ------------------------------------------------- what the browser calls

create or replace function app.create_household(p_bathroom text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  t timestamptz := app.clock();
  letters constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; -- 32, without I, O, 0, 1
  noise bytea := sha256(uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid()));
  k text := ''; hid bigint; ip text;
begin
  ip := md5(coalesce(split_part(nullif(current_setting('request.headers', true), '')::json ->> 'x-forwarded-for', ',', 1), ''));
  perform pg_advisory_xact_lock(0);
  delete from app.household_creations where at < t - interval '1 day';
  if (select count(*) from app.household_creations where ip_hash = ip and at > t - interval '1 hour') >= 5
     or (select count(*) from app.household_creations) >= 100 then
    raise exception 'slow_down';
  end if;
  insert into app.household_creations values (t, ip);

  for i in 0..11 loop
    k := k || case when i in (4, 8) then '-' else '' end || substr(letters, get_byte(noise, i) % 32 + 1, 1);
  end loop;
  insert into app.households (key_hash) values (app.hash_key(k)) returning id into hid;
  insert into app.bathrooms (household_id, name, free_since, settled_at)
    values (hid, app.clean_name(coalesce(nullif(btrim(p_bathroom), ''), 'Bathroom')), t, t);
  return jsonb_build_object('key', k, 'state', app.state(hid, t));
end $$;

create or replace function app.household_state(p_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare hid bigint := app.open_household(p_key); t timestamptz := app.clock(); bid bigint;
begin
  for bid in select id from app.bathrooms where household_id = hid loop
    perform app.settle(bid, t);
  end loop;
  return app.state(hid, t);
end $$;

create or replace function app.household_action(p_key text, p_action text, p_args jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  hid bigint := app.open_household(p_key);
  t timestamptz := app.clock();
  a jsonb := coalesce(p_args, '{}');
  b app.bathrooms; r app.reservations; l app.line;
  bid bigint; pid bigint; new_id bigint; mins int; s timestamptz; st text; v_door text;
begin
  -- Catch up on timeouts before changing anything.
  for bid in select id from app.bathrooms where household_id = hid loop
    perform app.settle(bid, t);
  end loop;
  update app.bathrooms set settled_at = t where household_id = hid;

  -- Look up whatever the request names, only inside this household.
  if a ? 'reservation' then
    select x.* into r from app.reservations x join app.bathrooms y on y.id = x.bathroom_id
     where x.id = (a ->> 'reservation')::bigint and y.household_id = hid;
    if r.id is null then raise exception 'changed'; end if;
  end if;
  if a ? 'entry' then
    select x.* into l from app.line x join app.bathrooms y on y.id = x.bathroom_id
     where x.id = (a ->> 'entry')::bigint and y.household_id = hid;
    if l.id is null then raise exception 'changed'; end if;
  end if;
  bid := coalesce(r.bathroom_id, l.bathroom_id, (a ->> 'bathroom')::bigint);
  if bid is not null then
    select * into b from app.bathrooms where id = bid and household_id = hid;
    if b.id is null then raise exception 'changed'; end if;
    st := app.status(bid, t);
  end if;
  mins := (a ->> 'minutes')::int;
  v_door := coalesce(a ->> 'door', 'private');
  if v_door not in ('private', 'knock', 'open') then raise exception 'bad_request'; end if;
  if p_action not in ('add_person', 'remove_person', 'add_bathroom') and bid is null then
    raise exception 'bad_request';
  end if;
  -- These change a visit, so it must still be the one the person saw.
  if p_action in ('done', 'add_time', 'set_door', 'knock', 'answer_knock')
     and (b.visit_id is null or b.visit_id is distinct from (a ->> 'visit')::bigint) then
    raise exception 'changed';
  end if;

  case p_action
  when 'need' then -- go in if it is free, otherwise get in line
    if mins is null or mins not in (2, 5, 10, 15) then raise exception 'bad_request'; end if;
    pid := app.person(hid, a ->> 'person');
    if b.visit_person = pid or exists (select 1 from app.line where bathroom_id = bid and person_id = pid) then
      raise exception 'already';
    end if;
    if st = 'free' and not exists (select 1 from app.reservations where bathroom_id = bid and status = 'waiting'
                                    and lower(during) < t + make_interval(mins => mins)) then
      perform app.start_visit(bid, pid, t + make_interval(mins => mins), 'private', null);
    else
      insert into app.line (bathroom_id, person_id, minutes, joined_at) values (bid, pid, mins, t) returning id into new_id;
    end if;
  when 'take_turn' then
    if b.up_entry is distinct from l.id then raise exception 'changed'; end if;
    delete from app.line where id = l.id;
    perform app.start_visit(bid, l.person_id, t + make_interval(mins => l.minutes), 'private', null);
  when 'leave_line' then
    if l.id is null then raise exception 'bad_request'; end if;
    delete from app.line where id = l.id;
  when 'check_in' then
    if r.status is distinct from 'waiting' or not (
         (st = 'held' and lower(r.during) <= t)
      or (st = 'free' and lower(r.during) <= t + interval '5 minutes'
          and not exists (select 1 from app.reservations where bathroom_id = bid and status = 'waiting' and lower(during) < lower(r.during))))
    then raise exception 'changed'; end if;
    update app.reservations set status = 'in' where id = r.id;
    perform app.start_visit(bid, r.person_id, greatest(upper(r.during), t + interval '2 minutes'), r.door, r.id);
  when 'done' then
    perform app.end_visit(bid, t);
  when 'add_time' then
    if mins is null or mins not in (2, 5, 10) then raise exception 'bad_request'; end if;
    if greatest(b.visit_until, t) + make_interval(mins => mins) > t + interval '2 hours' then raise exception 'too_long'; end if;
    update app.bathrooms set visit_until = greatest(visit_until, t) + make_interval(mins => mins) where id = bid;
  when 'set_door' then
    update app.bathrooms set visit_door = v_door where id = bid;
  when 'knock' then
    pid := app.person(hid, a ->> 'person');
    if pid = b.visit_person then raise exception 'already'; end if;
    if exists (select 1 from app.knocks where bathroom_id = bid and person_id = pid and knocked_at > t - interval '10 seconds') then
      raise exception 'just_knocked';
    end if;
    insert into app.knocks (bathroom_id, person_id, knocked_at) values (bid, pid, t)
      on conflict (bathroom_id, person_id) do update set knocked_at = t, reply = null, replied_at = null;
  when 'answer_knock' then
    if coalesce(a ->> 'reply', '') not in ('come_in', 'wait') then raise exception 'bad_request'; end if;
    update app.knocks set reply = a ->> 'reply', replied_at = t where id = (a ->> 'knock')::bigint and bathroom_id = bid;
    if not found then raise exception 'changed'; end if;
  when 'reserve' then -- a new one, or a change when "reservation" is given
    s := to_timestamp((a ->> 'start')::bigint / 1000);
    if mins is null or mins not in (15, 30, 45, 60) or s is null or extract(epoch from s)::bigint % 900 <> 0 then
      raise exception 'bad_request';
    end if;
    if r.id is not null and r.status <> 'waiting' then raise exception 'changed'; end if;
    if (s < t - interval '1 minute' and s is distinct from lower(r.during)) or s > t + interval '8 days' then
      raise exception 'bad_time';
    end if;
    pid := app.person(hid, a ->> 'person');
    if r.id is null and (select count(*) from app.reservations where bathroom_id = bid and status = 'waiting') >= 200 then
      raise exception 'too_many';
    end if;
    begin
      if r.id is null then
        insert into app.reservations (bathroom_id, person_id, during, door)
          values (bid, pid, tstzrange(s, s + make_interval(mins => mins)), v_door) returning id into new_id;
      else
        update app.reservations set person_id = pid, during = tstzrange(s, s + make_interval(mins => mins)), door = v_door
         where id = r.id;
        new_id := r.id;
      end if;
    exception when exclusion_violation then raise exception 'overlap';
    end;
    delete from app.reservations where bathroom_id = bid and upper(during) < t - interval '7 days';
  when 'cancel' then
    if r.status is distinct from 'waiting' then raise exception 'changed'; end if;
    delete from app.reservations where id = r.id;
  when 'add_person' then
    new_id := app.person(hid, a ->> 'person');
  when 'remove_person' then
    select id into pid from app.people where household_id = hid and lower(name) = lower(app.clean_name(a ->> 'person'));
    if pid is null then raise exception 'changed'; end if;
    for bid in select id from app.bathrooms where household_id = hid and visit_person = pid loop
      perform app.end_visit(bid, t);
    end loop;
    delete from app.people where id = pid; -- also their reservations and places in line
  when 'add_bathroom' then
    if (select count(*) from app.bathrooms where household_id = hid) >= 10 then raise exception 'too_many'; end if;
    insert into app.bathrooms (household_id, name, free_since, settled_at)
      values (hid, app.clean_name(a ->> 'name'), t, t) returning id into new_id;
  when 'rename_bathroom' then
    update app.bathrooms set name = app.clean_name(a ->> 'name') where id = bid;
  when 'remove_bathroom' then
    if (select count(*) from app.bathrooms where household_id = hid) < 2 then raise exception 'last_bathroom'; end if;
    delete from app.bathrooms where id = bid;
  else raise exception 'bad_request';
  end case;

  for bid in select id from app.bathrooms where household_id = hid loop
    perform app.settle(bid, t);
  end loop;
  return jsonb_build_object('id', new_id, 'state', app.state(hid, t));
end $$;

-- Thin public wrappers, so nothing with raised privileges sits in the
-- schema the web API exposes.
create or replace function public.create_household(p_bathroom text) returns jsonb
language sql volatile security invoker set search_path = '' as $$ select app.create_household(p_bathroom) $$;
create or replace function public.household_state(p_key text) returns jsonb
language sql volatile security invoker set search_path = '' as $$ select app.household_state(p_key) $$;
create or replace function public.household_action(p_key text, p_action text, p_args jsonb) returns jsonb
language sql volatile security invoker set search_path = '' as $$ select app.household_action(p_key, p_action, p_args) $$;

-- Postgres lets every role call new functions, so take that away and give
-- back only what the browser needs.
revoke all on all functions in schema app from public, anon, authenticated;
revoke all on function public.create_household(text), public.household_state(text),
  public.household_action(text, text, jsonb) from public, anon, authenticated;
grant usage on schema app to anon;
grant execute on function app.create_household(text), app.household_state(text),
  app.household_action(text, text, jsonb) to anon;
grant execute on function public.create_household(text), public.household_state(text),
  public.household_action(text, text, jsonb) to anon;

commit;
