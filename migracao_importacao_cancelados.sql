-- Resumo diário de importação: guarda os cancelados à parte para o relatório descontar.
-- "pedidos" e "itens" seguem sendo o total; greatest() preserva o histórico após o arquivamento.
alter table public.importacao_diaria
  add column if not exists pedidos_cancelados bigint not null default 0,
  add column if not exists itens_cancelados  bigint not null default 0;

create or replace function public.atualizar_importacao_diaria()
returns void
language sql
security definer
set search_path to 'public'
as $function$
  insert into public.importacao_diaria as r (data, pedidos, itens, pedidos_cancelados, itens_cancelados)
  select ((p.importado_em at time zone 'UTC') at time zone 'America/Sao_Paulo')::date,
         count(*), coalesce(sum(p.qtd_total_produto), 0),
         count(*) filter (where p.situacao = 'CANCELADO' or p.status_calculado = 'Cancelado'),
         coalesce(sum(p.qtd_total_produto) filter (where p.situacao = 'CANCELADO' or p.status_calculado = 'Cancelado'), 0)
    from public.pedidos p
   where p.importado_em is not null
   group by 1
  on conflict (data) do update
    set pedidos = greatest(r.pedidos, excluded.pedidos),
        itens = greatest(r.itens, excluded.itens),
        pedidos_cancelados = greatest(r.pedidos_cancelados, excluded.pedidos_cancelados),
        itens_cancelados = greatest(r.itens_cancelados, excluded.itens_cancelados),
        atualizado_em = now();
$function$;

select public.atualizar_importacao_diaria();
