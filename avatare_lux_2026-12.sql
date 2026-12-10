-- Avatare 💎 Lux (decembrie 2026): se cumpără din Shop cu 50 de monede și rămân ale elevului.
-- Crăciun de aur și Revelion VIP se pot cumpăra doar în decembrie și ianuarie.
alter table public.students add column if not exists lux_avatars text[] not null default '{}';

create or replace function public.lux_avatar_buy(p_key text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare me uuid := soc_me(); v_coins int; v_owned text[]; m int := extract(month from (now() at time zone 'Europe/Bucharest'));
        price constant int := 50;
begin
  if me is null then return jsonb_build_object('ok', false, 'msg', 'Neautorizat'); end if;
  if p_key is null or p_key not in ('lux_milionar','lux_rockstar','lux_f1','lux_imparat','lux_agent','lux_faraon','lux_craciun','lux_revelion') then
    return jsonb_build_object('ok', false, 'msg', 'Avatar necunoscut');
  end if;
  if p_key in ('lux_craciun','lux_revelion') and m not in (12, 1) then
    return jsonb_build_object('ok', false, 'msg', 'Doar în decembrie și ianuarie');
  end if;
  select coalesce(coins, 0), coalesce(lux_avatars, '{}') into v_coins, v_owned from students where id = me for update;
  if p_key = any(v_owned) then
    return jsonb_build_object('ok', false, 'msg', 'Îl ai deja', 'coins', v_coins, 'owned', to_jsonb(v_owned));
  end if;
  if v_coins < price then
    return jsonb_build_object('ok', false, 'msg', 'Fonduri insuficiente', 'coins', v_coins, 'owned', to_jsonb(v_owned));
  end if;
  update students set coins = coins - price, lux_avatars = array_append(coalesce(lux_avatars, '{}'), p_key)
   where id = me returning coins, lux_avatars into v_coins, v_owned;
  insert into coin_ledger(student_id, amount, reason) values (me, -price, 'shop:avatar_' || p_key);
  return jsonb_build_object('ok', true, 'coins', v_coins, 'owned', to_jsonb(v_owned));
end $$;
revoke all on function public.lux_avatar_buy(text) from public, anon;
grant execute on function public.lux_avatar_buy(text) to authenticated;

-- Alegerea avatarului: în plus față de cele gratuite, avatarele Lux cumpărate.
create or replace function public.soc_set_avatar(p_key text)
returns jsonb language plpgsql security definer set search_path to 'public' as $function$
-- O schimbare pe săptămână. În primele 10 minute după o schimbare mai poate corecta (dacă a apăsat greșit),
-- fără să repornească cele 7 zile.
declare me uuid := soc_me(); t timestamptz; grace boolean; v_owned text[];
begin
  if me is null then return jsonb_build_object('ok', false); end if;
  select avatar_changed_at, coalesce(lux_avatars, '{}') into t, v_owned from students where id = me for update;
  if p_key is not null and p_key not in ('fotbal','costum','medic','pianist','astronaut','chef','pompier','detectiv','pictor','pirat','rege','ninja','savant','dj','baschet','pilot','gamer','scafandru','cowboy','erou','toba')
     and not (p_key = any(v_owned)) then
    return jsonb_build_object('ok', false);
  end if;
  grace := t is not null and t > now() - interval '10 minutes';
  if t is not null and not grace and t > now() - interval '7 days' then
    return jsonb_build_object('ok', false, 'next', t + interval '7 days');
  end if;
  update students set prime_avatar = p_key, avatar_changed_at = case when grace then avatar_changed_at else now() end
   where id = me returning avatar_changed_at into t;
  return jsonb_build_object('ok', true, 'avatar', p_key, 'changed_at', t);
end $function$;
