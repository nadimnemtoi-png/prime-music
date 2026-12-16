-- Recital 2026 (rulat direct în Supabase pe 16.12.2026; aici doar pentru istoric).
-- Tabelele recital_program (programul + dacă e trimis) și recital_views (cine a deschis / văzut),
-- accesibile doar prin funcțiile recital_admin_get/save/publish (administrator) și recital_student (elev).
-- Programul inițial a fost introdus din lista profesorului, cu fiecare reprezentație legată de elevii ei.
create table if not exists public.recital_program (id int primary key default 1 check (id = 1), items jsonb not null default '[]'::jsonb, published boolean not null default false, published_at timestamptz, updated_at timestamptz not null default now());
create table if not exists public.recital_views (student_id uuid primary key references public.students(id) on delete cascade, opened_at timestamptz, program_seen_at timestamptz, last_seen_at timestamptz);
alter table public.recital_program enable row level security;
alter table public.recital_views enable row level security;
revoke all on public.recital_program from anon, authenticated;
revoke all on public.recital_views from anon, authenticated;
-- funcțiile: vezi definițiile din Supabase (recital_admin_get, recital_admin_save(jsonb), recital_admin_publish(boolean), recital_student(boolean))
