-- 18/12/2026 — aplicada no Supabase (migration balanco_ocupacao_mapa_tabela).
-- O detalhe do Estoque WMS por endereço (balanco_wms_detalhado, ~290 mil linhas,
-- 54 MB + sobra a cada regravação) passou a ser um arquivo gzip no Storage
-- (arquivos-abastecimento/balanco/wms_detalhado.json.gz, ver ingest.js
-- gravarDetalheWmsArquivo). A planta 3D lê esta tabela já agregada, gravada
-- pelo ingest no Atualizar Balanço. vw_ocupacao_mapa continua com o mesmo nome
-- e colunas, então planta3d.js não muda.
create table if not exists public.balanco_ocupacao_mapa (
  id bigint generated always as identity primary key,
  bloco text not null, rua int not null, predio int not null, piso int not null,
  enderecos int not null, saldo numeric not null, gerado_em timestamptz not null default now());
alter table public.balanco_ocupacao_mapa enable row level security;
create policy leitura_logado on public.balanco_ocupacao_mapa for select to authenticated using (true);
create policy escrita_somente_admin on public.balanco_ocupacao_mapa for all to authenticated
  using ((select perfil_atual()) = 'admin') with check ((select perfil_atual()) = 'admin');
revoke all on public.balanco_ocupacao_mapa from anon;

create or replace view public.vw_ocupacao_mapa as
select bloco, rua, predio, piso, enderecos::bigint as enderecos, saldo, gerado_em from public.balanco_ocupacao_mapa;
alter view public.vw_ocupacao_mapa set (security_invoker = false);
revoke all on public.vw_ocupacao_mapa from anon;
grant select on public.vw_ocupacao_mapa to authenticated;
