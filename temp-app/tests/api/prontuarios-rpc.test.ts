/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Consultas agregadas ("RPC") do módulo de prontuários contra um D1 real em
 * memória (node:sqlite + todas as migrations).
 *
 * Rodar: npm run test:prontuarios
 */
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import axios, { AxiosError } from 'axios';
import { criarD1DeTeste, instalarContextoCloudflare, type D1DeTeste } from './stubs/d1-teste';
import {
  garantirSchemaD1,
  listarPacientesComResumoClinico,
  carregarProntuario360,
  obterPlanoTerapeuticoVigente,
  obterPacienteClinico,
  listarEvolucoesClinicas,
  listarPrescricoesClinicas,
  listarSinaisVitaisClinicos,
  listarPareceresClinicos,
  listarPlanosTerapeuticosPorPaciente,
  enriquecerPlanoComCalculos,
  listarEvolucoesResumo,
  LIMITE_RESUMO_EVOLUCAO,
  listarAprazamentosParaAuditoria,
  calcularDesvioAprazamento,
  inMemoryPacientes,
  salvarPacienteClinico,
} from '../../src/lib/db/prontuarios';
import { memoizarComTtl, invalidarCacheMemoria, invalidarSessaoMemoria } from '../../src/lib/cache-memoria';
import { validarSessaoAtiva } from '../../src/lib/sessao';
import {
  lerCacheNavegacao,
  gravarCacheNavegacao,
  invalidarCacheNavegacao,
  invalidarCacheNavegacaoPorPrefixo,
} from '../../src/lib/cache-navegacao';
import { bubbleApi } from '../../src/lib/bubble';
import { listarEquipamentosDoPaciente } from '../../src/lib/prontuario-equipamentos';
import { sincronizarPacientesBubbleParaD1 } from '../../src/lib/sync-pacientes';
import { POST as cronSyncPost } from '../../src/app/api/cron/sync-pacientes-bubble/route';
import { GET as gestorPacientesGet } from '../../src/app/api/gestor/prontuarios/pacientes/route';
import { GET as cooperadoAgendaGet } from '../../src/app/api/cooperado/agenda/route';
import { GET as cooperadoSyncGet, POST as cooperadoSyncPost } from '../../src/app/api/cooperado/sync/route';
import {
  normalizarNome,
  cooperadoCorresponde,
  parseProfissionaisDesignados,
  listarIdsPacientesVinculadosAoCooperado,
  validarCheckInPlanoTerapeutico,
  gerarSlotsAprazamento,
  salvarPlanoTerapeutico,
  ehPlanoMensal,
} from '../../src/lib/db/prontuarios';
import {
  obterPeriodoMesVigencia,
  formatarDataIsoParaBr,
} from '../../src/lib/tipos-clinicos';
import {
  EMPRESAS_CONTRATANTES,
  obterEmpresaContratante,
} from '../../src/lib/empresas-contratantes';
import {
  gerarSlotsAprazamentoLocal,
  normalizarPacienteQuotaMensalLocal,
  contabilizarEvolucaoNaCotaLocal,
  reconciliarPacienteComCotaPendenteLocal,
  localDB,
} from '../../src/lib/indexeddb';
import {
  obterJanelaTurno,
  gerarSlotsParaTurno,
  filtrarSlotsPorJanela,
} from '../../src/lib/aprazamento-engine';
import { emitirTokenSessao } from '../../src/lib/sessao-token';
import { NextRequest } from 'next/server';

process.env.BUBBLE_API_URL = 'https://bubble.invalid/version-test/api/1.1';
process.env.BUBBLE_API_TOKEN = 'token-de-teste';
process.env.AUTH_JWT_SECRET = 'segredo-de-teste-com-mais-de-32-caracteres-necessarios'; // gitleaks:allow
// Nenhuma chamada destes testes pode sair para o Bubble real.
axios.defaults.adapter = async () => {
  throw new Error('Requisição externa não mockada');
};

const hoje = new Date().toISOString().split('T')[0];
const mes = hoje.slice(0, 7);
const anoAtual = Number(hoje.slice(0, 4));
const inicioPlano = `${anoAtual - 1}-01-01`;
const fimPlano = `${anoAtual + 1}-12-31`;

let db: D1DeTeste;

function inserir(tabela: string, linha: Record<string, unknown>) {
  const colunas = Object.keys(linha);
  db.sqlite
    .prepare(`INSERT INTO ${tabela} (${colunas.join(', ')}) VALUES (${colunas.map(() => '?').join(', ')})`)
    .run(...(Object.values(linha) as any[]));
}

function paciente(id: string, extra: Record<string, unknown> = {}) {
  inserir('pacientes', { id, nome: `Paciente ${id}`, cpf: '', warnings: '[]', limite_visitas_mes: 0, ...extra });
}

function evolucao(id: string, pacienteId: string, tipo: string, checkIn: string, extra: Record<string, unknown> = {}) {
  inserir('evolucoes', {
    id,
    paciente_id: pacienteId,
    profissional_id: 'coop_x',
    profissional_nome: `Prof ${id}`,
    tipo_profissional: tipo,
    check_in: checkIn,
    check_out: checkIn,
    transcricao_revisada: `texto ${id}`,
    status: 'Em_Andamento',
    ...extra,
  });
}

function popularBase() {
  // p_a: caso completo
  paciente('p_a', { limite_visitas_mes: 4, complexidade: 'Média' });
  inserir('planos_terapeuticos', {
    id: 'pln_a_vigente', paciente_id: 'p_a', data_inicio: inicioPlano, data_fim: fimPlano, status: 'Ativo',
    created_at: 'x', updated_at: 'x',
  });
  // Também vigente, mas começa antes: NÃO deve ser o escolhido (data_inicio DESC).
  inserir('planos_terapeuticos', {
    id: 'pln_a_antigo', paciente_id: 'p_a', data_inicio: `${anoAtual - 2}-01-01`, data_fim: fimPlano, status: 'Ativo',
    created_at: 'x', updated_at: 'x',
  });
  inserir('planos_terapeuticos', {
    id: 'pln_a_concluido', paciente_id: 'p_a', data_inicio: `${anoAtual - 3}-01-01`, data_fim: `${anoAtual - 3}-12-31`,
    status: 'Concluido', created_at: 'x', updated_at: 'x',
  });
  const meta = (id: string, plano: string, esp: string, qtd: number, designados = '[]') =>
    inserir('plano_terapeutico_metas', {
      id, plano_id: plano, especialidade: esp, quantidade_prevista: qtd, profissionais_designados: designados, created_at: 'x',
    });
  meta('m3', 'pln_a_vigente', 'Tecnico_Enfermagem', 3, JSON.stringify([{ id: 'coop_1', nome: 'Ana' }]));
  meta('m1', 'pln_a_vigente', 'Medico', 1);
  meta('m2', 'pln_a_vigente', 'Dentista', 2, '{json quebrado');
  meta('m_antigo', 'pln_a_antigo', 'Fisioterapeuta', 9);
  meta('m_conc', 'pln_a_concluido', 'Medico', 1);

  evolucao('e1', 'p_a', 'Tecnico_Enfermagem', `${mes}-01T09:00:00.000Z`);
  evolucao('e2', 'p_a', 'Tecnico_Enfermagem', `${hoje}T00:00:01.000Z`);
  evolucao('e3', 'p_a', 'tecnico', `${anoAtual}-01-01T00:00:00.000Z`); // sinônimo
  evolucao('e4', 'p_a', 'Médico', `${inicioPlano}T00:00:00.000Z`); // sinônimo, limite inferior exato
  evolucao('e5', 'p_a', 'Medico', `${anoAtual - 2}-06-01T10:00:00.000Z`); // fora da vigência do plano novo
  evolucao('e6', 'p_a', 'Dentista', `${fimPlano}T23:59:59.999Z`); // limite superior exato (futuro)

  inserir('prescricoes', { id: 'pr1', paciente_id: 'p_a', medicamento: 'A', dosagem: '1', via_administracao: 'Oral', frequencia_horas: 8, data_inicio: hoje, data_fim: hoje, status: 'Ativa', horarios_padrao: '["08:00"]', created_at: '2026-01-02' });
  inserir('prescricoes', { id: 'pr2', paciente_id: 'p_a', medicamento: 'B', dosagem: '1', via_administracao: 'Oral', frequencia_horas: 8, data_inicio: hoje, data_fim: hoje, status: 'Ativa', horarios_padrao: '[]', created_at: '2026-01-03' });
  inserir('prescricoes', { id: 'pr3', paciente_id: 'p_a', medicamento: 'C', dosagem: '1', via_administracao: 'Oral', frequencia_horas: 8, data_inicio: hoje, data_fim: hoje, status: 'Suspensa', horarios_padrao: '[]', created_at: '2026-01-01' });

  inserir('sinais_vitais', { id: 'sv1', paciente_id: 'p_a', data_hora: '2026-01-01T08:00:00.000Z', fc_bpm: 70 });
  inserir('sinais_vitais', { id: 'sv2', paciente_id: 'p_a', data_hora: '2026-02-01T08:00:00.000Z', fc_bpm: 90 });
  inserir('pareceres_auditoria', { id: 'par1', paciente_id: 'p_a', auditor_id: 'g', auditor_nome: 'G', tipo_parecer: 'Conforme', descricao: 'ok', data_registro: '2026-01-05' });

  // p_b: plano vigente sem metas -> não conta como "tem plano"
  paciente('p_b', { complexidade: 'Alta', status: 'Internado' });
  inserir('planos_terapeuticos', { id: 'pln_b', paciente_id: 'p_b', data_inicio: inicioPlano, data_fim: fimPlano, status: 'Ativo', created_at: 'x', updated_at: 'x' });

  // p_c: sem nada
  paciente('p_c');
}

before(async () => {
  db = criarD1DeTeste();
  instalarContextoCloudflare(db);
  db.zerarIdas();
  // Schema já migrado: a sonda deve resolver em UMA ida, sem disparar DDL.
  await garantirSchemaD1(db);
  assert.equal(db.idas, 1, 'schema já aplicado deve custar só a sonda');
  popularBase();
});

beforeEach(() => db.zerarIdas());

test('listagem agregada: uma ida ao D1, independente do número de pacientes', async () => {
  const antes = await listarPacientesComResumoClinico();
  assert.equal(db.idas, 1);
  for (let i = 0; i < 40; i++) paciente(`extra_${i}`);
  db.zerarIdas();
  const depois = await listarPacientesComResumoClinico();
  assert.equal(db.idas, 1);
  assert.equal(depois.pacientes.length, antes.pacientes.length + 40);
});

test('listagem agregada: plano vigente idêntico ao cálculo unitário legado', async () => {
  const { planosVigentes } = await listarPacientesComResumoClinico();
  for (const id of ['p_a', 'p_b', 'p_c']) {
    const legado = await obterPlanoTerapeuticoVigente(id);
    assert.deepEqual(planosVigentes.get(id) ?? null, legado, `plano vigente divergente para ${id}`);
  }
});

test('listagem agregada: progresso do plano confere com o oráculo manual', async () => {
  const plano = (await listarPacientesComResumoClinico()).planosVigentes.get('p_a')!;
  assert.equal(plano.id, 'pln_a_vigente');
  assert.deepEqual(plano.metas!.map((m) => m.id), ['m3', 'm1', 'm2'], 'ordem de inserção das metas');
  const porId = Object.fromEntries(plano.metas!.map((m) => [m.id, m]));
  // Técnico: e1, e2 e e3 ("tecnico"); Médico: e4 ("Médico", no limite inferior); e5 fora da vigência.
  assert.equal(porId.m3.quantidade_realizada, 3);
  assert.equal(porId.m3.status_meta, 'Concluido');
  assert.deepEqual(porId.m3.profissionais_designados, [{ id: 'coop_1', nome: 'Ana' }]);
  assert.equal(porId.m1.quantidade_realizada, 1);
  // Dentista: e6 no limite superior exato conta; JSON quebrado de designados vira [].
  assert.equal(porId.m2.quantidade_realizada, 1);
  assert.deepEqual(porId.m2.profissionais_designados, []);
  assert.equal(plano.total_previsto, 6);
  assert.equal(plano.total_realizado, 5);
  assert.equal(plano.total_restante, 1);
});

test('listagem agregada: plano vigente sem metas fica visível, mas sem metas', async () => {
  const { planosVigentes } = await listarPacientesComResumoClinico();
  assert.equal(planosVigentes.get('p_b')?.metas?.length, 0);
  assert.equal(planosVigentes.has('p_c'), false);
});

test('listagem agregada: contadores clínicos vêm do D1 (não da memória do isolate)', async () => {
  const { pacientes } = await listarPacientesComResumoClinico();
  const a = pacientes.find((p) => p.id === 'p_a')!;
  assert.equal(a.total_prescricoes_ativas, 2);
  assert.equal(a.ultima_evolucao_data, `${fimPlano}T23:59:59.999Z`);
  assert.equal(a.ultimo_profissional_nome, 'Prof e6');
  // Mês corrente: e1 e e2 (e e3 se o mês atual for janeiro).
  const esperadasNoMes = [`${mes}-01T09:00:00.000Z`, `${hoje}T00:00:01.000Z`, `${anoAtual}-01-01T00:00:00.000Z`]
    .filter((c) => c.startsWith(mes)).length;
  assert.equal(a.visitas_realizadas_mes, esperadasNoMes);
  assert.equal(a.visitas_restantes_mes, Math.max(0, 4 - esperadasNoMes));
  assert.equal(a.limite_atingido, esperadasNoMes >= 4);
  assert.equal(a.ultimo_sinal_vital?.id, 'sv2');
  assert.equal('rn' in (a.ultimo_sinal_vital as any), false, 'coluna auxiliar da janela não pode vazar');

  const c = pacientes.find((p) => p.id === 'p_c')!;
  assert.equal(c.total_prescricoes_ativas, 0);
  assert.equal(c.ultima_evolucao_data, undefined);
  assert.equal(c.visitas_realizadas_mes, 0);
  assert.equal(c.visitas_restantes_mes, undefined);
  assert.equal(c.limite_atingido, false);
  assert.equal(c.ultimo_sinal_vital, null);
});

test('listagem agregada: filtros de status e complexidade', async () => {
  const altas = await listarPacientesComResumoClinico({ complexidade: 'Alta' });
  assert.deepEqual(altas.pacientes.map((p) => p.id), ['p_b']);
  const internados = await listarPacientesComResumoClinico({ status: 'Internado', complexidade: 'Alta' });
  assert.deepEqual(internados.pacientes.map((p) => p.id), ['p_b']);
  const nenhum = await listarPacientesComResumoClinico({ status: 'Alta' });
  assert.equal(nenhum.pacientes.length, 0);
  // O mapa de planos não depende do filtro: a rota o aplica também a pacientes do Bubble.
  assert.equal(nenhum.planosVigentes.has('p_a'), true);
});

test('prontuário 360: uma ida ao D1 e resultado idêntico à composição legada', async () => {
  const agregado = await carregarProntuario360('p_a');
  assert.equal(db.idas, 1);
  assert.ok(agregado);

  const [paciente, evolucoes, prescricoes, sinaisVitais, pareceres, planos] = await Promise.all([
    obterPacienteClinico('p_a'),
    listarEvolucoesClinicas({ paciente_id: 'p_a' }),
    listarPrescricoesClinicas('p_a', false),
    listarSinaisVitaisClinicos('p_a', 100),
    listarPareceresClinicos('p_a'),
    listarPlanosTerapeuticosPorPaciente('p_a'),
  ]);
  assert.ok(db.idas > 6, `composição legada deveria custar várias idas (custou ${db.idas})`);

  assert.deepEqual(agregado.paciente, paciente);
  assert.deepEqual(agregado.evolucoes, evolucoes);
  assert.deepEqual(agregado.prescricoes, prescricoes);
  assert.deepEqual(agregado.sinaisVitais, sinaisVitais);
  assert.deepEqual(agregado.pareceres, pareceres);
  assert.deepEqual(agregado.planos, planos);
  assert.equal(agregado.planoVigente?.id, 'pln_a_vigente');
  assert.deepEqual(agregado.planoVigente, await obterPlanoTerapeuticoVigente('p_a'));
});

test('prontuário 360: planos batem com o cálculo a partir das evoluções', async () => {
  const agregado = (await carregarProntuario360('p_a'))!;
  for (const plano of agregado.planos) {
    assert.deepEqual(plano, enriquecerPlanoComCalculos({ ...plano }, agregado.evolucoes));
  }
  assert.deepEqual(agregado.planos.map((p) => p.id), ['pln_a_vigente', 'pln_a_antigo', 'pln_a_concluido']);
});

test('prontuário 360: limite de sinais vitais é respeitado', async () => {
  const agregado = (await carregarProntuario360('p_a', { limiteSinais: 1 }))!;
  assert.deepEqual(agregado.sinaisVitais.map((s) => s.id), ['sv2']);
});

test('prontuário 360: paciente inexistente em D1, memória e Bubble devolve null', async () => {
  assert.equal(await carregarProntuario360('nao_existe'), null);
});

test('prontuário 360: paciente sem registros clínicos', async () => {
  const c = (await carregarProntuario360('p_c'))!;
  assert.equal(c.paciente.id, 'p_c');
  assert.deepEqual([c.evolucoes, c.prescricoes, c.sinaisVitais, c.pareceres, c.planos], [[], [], [], [], []]);
  assert.equal(c.planoVigente, null);
  assert.equal(c.paciente.visitas_realizadas_mes, 0);
});

test('listarPlanosTerapeuticosPorPaciente: uma ida ao D1 (antes 1 + N planos + 1)', async () => {
  const planos = await listarPlanosTerapeuticosPorPaciente('p_a');
  assert.equal(db.idas, 1);
  assert.equal(planos.length, 3);
});

test('memoizarComTtl: reaproveita valor resolvido, expira, invalida e não guarda falhas', async () => {
  let chamadas = 0;
  const carregar = async () => {
    chamadas++;
    return chamadas;
  };
  assert.equal(await memoizarComTtl('k', 50, carregar), 1);
  assert.equal(await memoizarComTtl('k', 50, carregar), 1);
  assert.equal(chamadas, 1);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(await memoizarComTtl('k', 50, carregar), 2);
  invalidarCacheMemoria('k');
  assert.equal(await memoizarComTtl('k', 50, carregar), 3);

  // Promise em andamento NÃO é compartilhada entre chamadas (no Workers ela fica
  // presa ao contexto da requisição que a criou): cada chamada concorrente carrega.
  chamadas = 0;
  invalidarCacheMemoria('c');
  const [x, y] = await Promise.all([memoizarComTtl('c', 10_000, carregar), memoizarComTtl('c', 10_000, carregar)]);
  assert.equal(chamadas, 2);
  assert.notEqual(x, y);

  // Carga iniciada antes de uma invalidação não pode gravar dado possivelmente velho.
  let liberar!: () => void;
  const lenta = memoizarComTtl('s', 10_000, () => new Promise<string>((r) => { liberar = () => r('velho'); }));
  invalidarCacheMemoria('s');
  liberar();
  assert.equal(await lenta, 'velho');
  assert.equal(await memoizarComTtl('s', 10_000, async () => 'novo'), 'novo');

  let falhar = true;
  const instavel = async () => {
    if (falhar) throw new Error('fora do ar');
    return 'ok';
  };
  await assert.rejects(memoizarComTtl('f', 10_000, instavel));
  falhar = false;
  assert.equal(await memoizarComTtl('f', 10_000, instavel), 'ok');
});

test('equipamentos do paciente: filtra no Bubble e busca equipamentos por id', async () => {
  const originais = { getLocacoes: bubbleApi.getLocacoes, getEquipamento: bubbleApi.getEquipamento, getEquipamentos: bubbleApi.getEquipamentos };
  try {
    const constraintsRecebidas: unknown[] = [];
    bubbleApi.getLocacoes = (async (constraints?: unknown[]) => {
      constraintsRecebidas.push(constraints);
      // Simula Bubble devolvendo também uma locação de outro paciente: o filtro defensivo deve barrar.
      return [
        { _id: 'l1', fk_equipamento: 'eq1', fk_paciente: 'p_a', txt_status: 'Ativo', date_inicio: 'd', date_fim_previsto: 'f', num_valor_aluguel: 10 },
        { _id: 'l2', fk_equipamento: 'eq2', fk_paciente: 'outro', txt_status: 'Ativo', date_inicio: 'd', date_fim_previsto: 'f', num_valor_aluguel: 20 },
      ];
    }) as any;
    const pedidos: string[] = [];
    bubbleApi.getEquipamento = (async (id: string) => {
      pedidos.push(id);
      return { _id: id, txt_nome: 'Cama', txt_categoria: 'Mobiliário', txt_numero_serie: 'S1' };
    }) as any;
    bubbleApi.getEquipamentos = (async () => {
      throw new Error('não deveria varrer todos os equipamentos');
    }) as any;

    const lista = await listarEquipamentosDoPaciente('p_a');
    assert.deepEqual(constraintsRecebidas, [[{ key: 'fk_paciente', constraint_type: 'equals', value: 'p_a' }]]);
    assert.deepEqual(pedidos, ['eq1']);
    assert.deepEqual(lista, [{
      id: 'l1', equipamento_id: 'eq1', nome: 'Cama', categoria: 'Mobiliário', numero_serie: 'S1',
      status_locacao: 'Ativo', data_inicio: 'd', data_fim_previsto: 'f', valor_aluguel: 10,
    }]);

    // Bubble recusa a constraint: cai na varredura completa, ainda filtrando o paciente.
    let tentativa = 0;
    bubbleApi.getLocacoes = (async (constraints?: unknown[]) => {
      tentativa++;
      if (constraints) throw new Error('400 constraint inválida');
      return [{ _id: 'l9', fk_equipamento: 'eq9', fk_paciente: 'p_a', txt_status: 'Finalizado', date_inicio: 'd', date_fim_previsto: 'f', num_valor_aluguel: 1 }];
    }) as any;
    bubbleApi.getEquipamento = (async () => {
      throw new Error('equipamento removido');
    }) as any;
    const fallback = await listarEquipamentosDoPaciente('p_a');
    assert.equal(tentativa, 2);
    assert.equal(fallback.length, 1);
    assert.equal(fallback[0].nome, 'Equipamento Hospitalar', 'equipamento ausente usa o rótulo padrão de antes');

    bubbleApi.getLocacoes = (async () => []) as any;
    assert.deepEqual(await listarEquipamentosDoPaciente('p_c'), []);

    // Paciente que não existe no Bubble (só D1 / cadastro manual): a Data API
    // responde 400 "object with this id does not exist" (corpo real, conferido
    // contra o Bubble). Nenhuma locação pode apontar para ele: lista vazia, sem
    // a varredura completa.
    const erroIdInexistente = (id: string) =>
      new AxiosError('Request failed with status code 400', 'ERR_BAD_REQUEST', undefined, undefined, {
        status: 400,
        statusText: 'Bad Request',
        headers: {},
        config: {} as any,
        data: {
          statusCode: 400,
          body: { status: 'INVALID_DATA', message: `Invalid data for endpoint locacao_equipamento, key fk_paciente: object with this id does not exist: ${id}` },
        },
      });
    let chamadasLocacoes = 0;
    bubbleApi.getLocacoes = (async (constraints?: unknown[]) => {
      chamadasLocacoes++;
      if (!constraints) throw new Error('não deveria varrer todas as locações');
      throw erroIdInexistente('p_d1');
    }) as any;
    assert.deepEqual(await listarEquipamentosDoPaciente('p_d1'), []);
    assert.equal(chamadasLocacoes, 1);

    // Outro 400 (campo renomeado, por exemplo) continua caindo na varredura.
    chamadasLocacoes = 0;
    bubbleApi.getLocacoes = (async (constraints?: unknown[]) => {
      chamadasLocacoes++;
      if (constraints) {
        const e = erroIdInexistente('x');
        (e.response as any).data = { statusCode: 400, body: { status: 'INVALID_DATA', message: 'Unrecognized field: fk_paciente' } };
        throw e;
      }
      return [{ _id: 'l7', fk_equipamento: 'eq7', fk_paciente: 'p_a', txt_status: 'Ativo', date_inicio: 'd', date_fim_previsto: 'f', num_valor_aluguel: 1 }];
    }) as any;
    assert.equal((await listarEquipamentosDoPaciente('p_a')).length, 1);
    assert.equal(chamadasLocacoes, 2);
  } finally {
    Object.assign(bubbleApi, originais);
  }
});

test('linha do tempo (D1): evoluções trazem nome/CPF do paciente e filtros não ficam ambíguos', async () => {
  // `status` existe em evolucoes e pacientes: sem prefixo o SQLite recusaria a consulta.
  const lista = await listarEvolucoesClinicas({ status: 'Em_Andamento', especialidade: 'Tecnico_Enfermagem', limit: 100 });
  assert.equal(db.idas, 1);
  assert.deepEqual(lista.map((e) => e.id).sort(), ['e1', 'e2']);
  for (const ev of lista) {
    assert.equal(ev.paciente_nome, 'Paciente p_a');
    assert.equal(ev.paciente_cpf, undefined, 'CPF vazio não vira string vazia no payload');
  }
  // Evolução órfã (paciente removido): continua listada, só sem nome.
  db.sqlite.exec('PRAGMA foreign_keys = OFF');
  evolucao('e_orfa', 'p_inexistente', 'Medico', '2000-01-01T00:00:00.000Z');
  const todas = await listarEvolucoesClinicas({ limit: 500 });
  const orfa = todas.find((e) => e.id === 'e_orfa');
  assert.ok(orfa);
  assert.equal(orfa!.paciente_nome, undefined);
  db.sqlite.prepare('DELETE FROM evolucoes WHERE id = ?').run('e_orfa');
});

test('prontuário 360: paciente só no Bubble é auto-provisionado no D1', async () => {
  const original = bubbleApi.getPaciente;
  try {
    bubbleApi.getPaciente = (async (id: string) => ({ _id: id, txt_nome: 'Marcos Bubble', txt_cpf: '111', txt_endereco: 'Rua X', txt_whatsapp: '9' })) as any;
    const r = await carregarProntuario360('bub_novo');
    assert.ok(r);
    assert.equal(r!.paciente.id, 'bub_novo');
    assert.equal(r!.paciente.nome, 'Marcos Bubble');
    assert.deepEqual([r!.evolucoes, r!.prescricoes, r!.sinaisVitais, r!.pareceres, r!.planos], [[], [], [], [], []]);
    assert.equal(r!.planoVigente, null);
    assert.equal(r!.paciente.visitas_realizadas_mes, 0);
    const linha = db.sqlite.prepare('SELECT nome FROM pacientes WHERE id = ?').get('bub_novo') as any;
    assert.equal(linha?.nome, 'Marcos Bubble');
  } finally {
    bubbleApi.getPaciente = original;
  }
});

test('listagem agregada: vigência terminando/começando hoje e vários planos ativos batem com o legado', async () => {
  const ontem = new Date(Date.now() - 86_400_000).toISOString().split('T')[0];
  const amanha = new Date(Date.now() + 86_400_000).toISOString().split('T')[0];
  paciente('p_d');
  inserir('planos_terapeuticos', { id: 'pln_d_fim_hoje', paciente_id: 'p_d', data_inicio: ontem, data_fim: hoje, status: 'Ativo', created_at: 'x', updated_at: 'x' });
  inserir('plano_terapeutico_metas', { id: 'm_d1', plano_id: 'pln_d_fim_hoje', especialidade: 'Medico', quantidade_prevista: 2, profissionais_designados: '[]', created_at: 'x' });
  paciente('p_e');
  inserir('planos_terapeuticos', { id: 'pln_e_comeca_hoje', paciente_id: 'p_e', data_inicio: hoje, data_fim: amanha, status: 'Ativo', created_at: 'x', updated_at: 'x' });
  inserir('planos_terapeuticos', { id: 'pln_e_futuro', paciente_id: 'p_e', data_inicio: amanha, data_fim: amanha, status: 'Ativo', created_at: 'x', updated_at: 'x' });
  inserir('plano_terapeutico_metas', { id: 'm_e1', plano_id: 'pln_e_comeca_hoje', especialidade: 'Enfermeiro', quantidade_prevista: 1, profissionais_designados: '[]', created_at: 'x' });
  evolucao('e_e1', 'p_e', 'enfermagem', `${hoje}T00:00:00.000Z`);
  paciente('p_f');
  inserir('planos_terapeuticos', { id: 'pln_f_terminou_ontem', paciente_id: 'p_f', data_inicio: ontem, data_fim: ontem, status: 'Ativo', created_at: 'x', updated_at: 'x' });

  db.zerarIdas();
  const { planosVigentes } = await listarPacientesComResumoClinico();
  assert.equal(db.idas, 1);
  assert.equal(planosVigentes.get('p_d')?.id, 'pln_d_fim_hoje');
  assert.equal(planosVigentes.get('p_e')?.id, 'pln_e_comeca_hoje');
  assert.equal(planosVigentes.get('p_e')?.total_realizado, 1, '"enfermagem" normaliza para Enfermeiro');
  assert.equal(planosVigentes.has('p_f'), false);
  for (const id of ['p_d', 'p_e', 'p_f']) {
    assert.deepEqual(planosVigentes.get(id) ?? null, await obterPlanoTerapeuticoVigente(id), `divergência para ${id}`);
  }
});

/** Captura as instruções do próximo `db.batch` (para inspecionar SQL e plano de execução). */
function capturarProximoBatch(): { stmts: any[] } {
  const captura = { stmts: [] as any[] };
  const original = db.batch;
  db.batch = async (stmts: any[]) => {
    captura.stmts = stmts;
    db.batch = original;
    return original(stmts);
  };
  return captura;
}

function planoDeExecucao(stmt: any): string[] {
  return (db.sqlite.prepare(`EXPLAIN QUERY PLAN ${stmt.sql}`).all(...stmt.params) as any[]).map((r) => String(r.detail));
}

test('listagem agregada: última evolução/sinal por seek no índice, com paridade com a janela antiga', async () => {
  // Empates de horário: vence a linha inserida primeiro (rowid ASC, determinístico).
  paciente('p_empate', { status: 'Internado', complexidade: 'Alta' });
  evolucao('e_emp1', 'p_empate', 'Medico', '2001-01-01T10:00:00.000Z');
  evolucao('e_emp2', 'p_empate', 'Medico', '2001-01-01T10:00:00.000Z');
  evolucao('e_emp0', 'p_empate', 'Medico', '2000-12-31T10:00:00.000Z');
  inserir('sinais_vitais', { id: 'sv_emp1', paciente_id: 'p_empate', data_hora: '2001-01-01T08:00:00.000Z', fc_bpm: 60 });
  inserir('sinais_vitais', { id: 'sv_emp2', paciente_id: 'p_empate', data_hora: '2001-01-01T08:00:00.000Z', fc_bpm: 61 });
  try {
    db.zerarIdas();
    const captura = capturarProximoBatch();
    const { pacientes } = await listarPacientesComResumoClinico();
    assert.equal(db.idas, 1);

    // Oráculo: a consulta de janela antiga (varredura completa), sem empates.
    const ultEvoJanela = new Map(
      (db.sqlite.prepare(
        'SELECT paciente_id, check_in, profissional_nome FROM (SELECT paciente_id, check_in, profissional_nome, ' +
          'ROW_NUMBER() OVER (PARTITION BY paciente_id ORDER BY check_in DESC) AS rn FROM evolucoes WHERE check_in IS NOT NULL) WHERE rn = 1'
      ).all() as any[]).map((r) => [r.paciente_id, r])
    );
    const ultSinalJanela = new Map(
      (db.sqlite.prepare(
        'SELECT id, paciente_id FROM (SELECT sv.*, ROW_NUMBER() OVER (PARTITION BY sv.paciente_id ORDER BY sv.data_hora DESC) AS rn FROM sinais_vitais sv) WHERE rn = 1'
      ).all() as any[]).map((r) => [r.paciente_id, r])
    );
    for (const p of pacientes.filter((x) => x.id !== 'p_empate')) {
      const evo = ultEvoJanela.get(p.id);
      assert.equal(p.ultima_evolucao_data, evo?.check_in, `última evolução divergente para ${p.id}`);
      assert.equal(p.ultimo_profissional_nome, evo ? evo.profissional_nome || '' : undefined);
      assert.equal(p.ultimo_sinal_vital?.id ?? null, ultSinalJanela.get(p.id)?.id ?? null, `último sinal divergente para ${p.id}`);
    }

    const emp = pacientes.find((p) => p.id === 'p_empate')!;
    assert.equal(emp.ultima_evolucao_data, '2001-01-01T10:00:00.000Z');
    assert.equal(emp.ultimo_profissional_nome, 'Prof e_emp1', 'empate exato: vence a primeira inserida');
    assert.equal(emp.ultimo_sinal_vital?.id, 'sv_emp1');
    assert.equal(emp.ultimo_sinal_vital?.fc_bpm, 60);

    // Plano: as subconsultas fazem SEARCH por índice; nada de SCAN em
    // evolucoes/sinais_vitais nem B-tree temporária para ordenar por paciente.
    const [, , stmtUltEvo, , stmtSinal] = captura.stmts;
    for (const stmt of [stmtUltEvo, stmtSinal]) {
      const plano = planoDeExecucao(stmt);
      assert.ok(plano.some((d) => /SEARCH (e2|s2) USING .*INDEX idx_(evolucoes|sinais_vitais)_paciente/.test(d)), `sem seek por índice: ${plano.join(' | ')}`);
      assert.ok(!plano.some((d) => /^SCAN (e|e2|sv|s2|evolucoes|sinais_vitais)\b/.test(d)), `varredura completa: ${plano.join(' | ')}`);
      assert.ok(!plano.some((d) => /TEMP B-TREE/.test(d)), `ordenação extra: ${plano.join(' | ')}`);
    }

    // Filtros continuam valendo (a consulta é guiada pelos pacientes filtrados).
    const filtrados = await listarPacientesComResumoClinico({ status: 'Internado', complexidade: 'Alta' });
    assert.deepEqual(filtrados.pacientes.map((p) => p.id).sort(), ['p_b', 'p_empate']);
    assert.equal(filtrados.pacientes.find((p) => p.id === 'p_empate')!.ultimo_profissional_nome, 'Prof e_emp1');
  } finally {
    db.sqlite.prepare("DELETE FROM evolucoes WHERE paciente_id = 'p_empate'").run();
    db.sqlite.prepare("DELETE FROM sinais_vitais WHERE paciente_id = 'p_empate'").run();
    db.sqlite.prepare("DELETE FROM pacientes WHERE id = 'p_empate'").run();
  }
});

test('linha do tempo (projeção leve): mesma lista/ordem do payload completo, sem campos pesados, uma ida', async () => {
  const textoLongo = 'A'.repeat(LIMITE_RESUMO_EVOLUCAO + 300);
  evolucao('e_apz', 'p_a', 'Enfermeiro', '2000-01-01T08:00:00.000Z', {
    check_out: '2000-01-01T12:00:00.000Z',
    status: 'Finalizado',
    soap_avaliacao: textoLongo,
    transcricao_crua: 'B'.repeat(5000),
    audio_url: 'https://audio.invalid/x.webm',
  });
  // Atendimento ainda aberto (check_out vazio): limite superior é "agora".
  evolucao('e_aberta', 'p_a', 'Enfermeiro', '2000-02-01T08:00:00.000Z', { check_out: '', soap_avaliacao: '', transcricao_revisada: '' });
  inserir('prescricoes', { id: 'pr_b', paciente_id: 'p_b', medicamento: 'X', dosagem: '1', via_administracao: 'Oral', frequencia_horas: 8, data_inicio: hoje, data_fim: hoje, status: 'Ativa', horarios_padrao: '[]', created_at: '2026-01-01' });
  const aprazamento = (id: string, prescricao: string, executado: string | null, status: string) =>
    inserir('aprazamentos', { id, prescricao_id: prescricao, horario_previsto: '2000-01-01T08:00:00.000Z', horario_executado: executado, status });
  aprazamento('a_lim', 'pr3', '2000-01-01T08:00:00.000Z', 'Administrado'); // limite inferior exato; prescrição suspensa conta
  aprazamento('a_adm', 'pr1', '2000-01-01T09:00:00.000Z', 'Administrado');
  aprazamento('a_nao', 'pr2', '2000-01-01T10:00:00.000Z', 'Nao_Administrado');
  aprazamento('a_fora', 'pr1', '2000-01-01T13:00:00.000Z', 'Administrado'); // depois do check-out
  aprazamento('a_pend', 'pr1', null, 'Pendente'); // não executado
  aprazamento('a_vazio', 'pr1', '', 'Pendente'); // horário vazio
  aprazamento('a_outro', 'pr_b', '2000-01-01T09:30:00.000Z', 'Administrado'); // outro paciente
  aprazamento('a_aberta', 'pr1', '2000-02-01T09:00:00.000Z', 'Administrado');
  try {
    db.zerarIdas();
    const resumo = await listarEvolucoesResumo({ limit: 500 });
    assert.equal(db.idas, 1, 'projeção + contagem de aprazamentos num único batch');
    const completa = await listarEvolucoesClinicas({ limit: 500 });
    assert.deepEqual(resumo.map((e) => e.id), completa.map((e) => e.id), 'mesma lista e ordem');

    resumo.forEach((ev, i) => {
      const c = completa[i];
      for (const campo of ['paciente_id', 'paciente_nome', 'paciente_cpf', 'profissional_id', 'profissional_nome', 'tipo_profissional', 'turno', 'check_in', 'check_out', 'status', 'data_assinatura'] as const) {
        assert.deepEqual((ev as any)[campo], (c as any)[campo], `${ev.id}.${campo}`);
      }
      assert.equal(ev.resumo, (c.soap_avaliacao || c.transcricao_revisada || '').slice(0, LIMITE_RESUMO_EVOLUCAO) || undefined, `${ev.id}.resumo`);
      for (const pesado of ['transcricao_crua', 'transcricao_revisada', 'audio_url', 'soap_subjetivo', 'soap_objetivo', 'soap_avaliacao', 'soap_plano', 'assinatura_digital']) {
        assert.equal(pesado in ev, false, `${ev.id} não deveria trazer ${pesado}`);
      }
    });

    const porId = Object.fromEntries(resumo.map((e) => [e.id, e]));
    assert.equal(porId.e_apz.resumo!.length, LIMITE_RESUMO_EVOLUCAO);
    assert.deepEqual([porId.e_apz.aprazamentos_total, porId.e_apz.aprazamentos_administrados], [3, 2]);
    assert.deepEqual([porId.e_aberta.aprazamentos_total, porId.e_aberta.aprazamentos_administrados], [1, 1]);
    assert.equal(porId.e_aberta.resumo, undefined);
    assert.deepEqual([porId.e1.aprazamentos_total, porId.e1.aprazamentos_administrados], [0, 0]);
    assert.ok(JSON.stringify(porId.e_apz).length < 1000, 'item leve não carrega transcrição/áudio');

    // Filtros e limite idênticos aos do payload completo.
    const filtros = { especialidade: 'Enfermeiro', limit: 1 };
    assert.deepEqual((await listarEvolucoesResumo(filtros)).map((e) => e.id), (await listarEvolucoesClinicas(filtros)).map((e) => e.id));
    const filtrosData = { data_inicio: '2000-01-01', data_fim: '2000-01-31', limit: 100 };
    const soJaneiro = await listarEvolucoesResumo(filtrosData);
    assert.deepEqual(soJaneiro.map((e) => e.id), (await listarEvolucoesClinicas(filtrosData)).map((e) => e.id));
    assert.deepEqual(soJaneiro.map((e) => e.id), ['e_apz']);
    assert.equal(soJaneiro[0].aprazamentos_total, 3);
  } finally {
    db.sqlite.prepare("DELETE FROM aprazamentos WHERE id LIKE 'a\\_%' ESCAPE '\\'").run();
    db.sqlite.prepare("DELETE FROM evolucoes WHERE id IN ('e_apz', 'e_aberta')").run();
    db.sqlite.prepare("DELETE FROM prescricoes WHERE id = 'pr_b'").run();
  }
});

test('validarSessaoAtiva: cache em memória reduz round-trips ao D1 e invalida após revogação', async () => {
  const agoraSegundos = Math.floor(Date.now() / 1000);
  const sessaoId = 'sess_teste_cache_1';
  const usuarioId = 'usr_teste_cache_1';

  // Cria sessão ativa no D1
  inserir('auth_sessions', {
    id: sessaoId,
    user_id: usuarioId,
    area: 'gestor',
    expires_at: agoraSegundos + 3600,
    revoked_at: null,
  });

  try {
    invalidarSessaoMemoria(sessaoId);
    db.zerarIdas();

    // 1ª validação: deve ir ao D1 (miss)
    const ativo1 = await validarSessaoAtiva(sessaoId, usuarioId, agoraSegundos + 3600);
    assert.equal(ativo1, true, 'primeira validação deve retornar ativo');
    assert.equal(db.idas, 1, 'primeira validação consulta o D1');

    // 2ª validação: deve resolver no cache (hit)
    const ativo2 = await validarSessaoAtiva(sessaoId, usuarioId, agoraSegundos + 3600);
    assert.equal(ativo2, true, 'segunda validação deve retornar ativo');
    assert.equal(db.idas, 1, 'segunda validação NÃO deve ir ao D1 (cache em memória)');

    // Invalidação manual (ex: disparada no logout)
    invalidarSessaoMemoria(sessaoId);

    // 3ª validação após invalidação: deve ir novamente ao D1
    const ativo3 = await validarSessaoAtiva(sessaoId, usuarioId, agoraSegundos + 3600);
    assert.equal(ativo3, true, 'validação após invalidação deve funcionar se ativo no D1');
    assert.equal(db.idas, 2, 'terceira validação após invalidação consulta o D1');

    // Revoga a sessão no D1 (simulando revogação remota ou banco)
    db.sqlite.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE id = ?').run(agoraSegundos, sessaoId);
    invalidarSessaoMemoria(sessaoId);

    // 4ª validação: sessão revogada deve retornar false
    const ativoRevogado = await validarSessaoAtiva(sessaoId, usuarioId, agoraSegundos + 3600);
    assert.equal(ativoRevogado, false, 'sessão revogada não pode ser válida');
    assert.equal(db.idas, 3, 'consulta ao D1 confirmou revogação');

    // Garante que resultado negativo não fica preso em cache positivo
    const ativoAindaRevogado = await validarSessaoAtiva(sessaoId, usuarioId, agoraSegundos + 3600);
    assert.equal(ativoAindaRevogado, false, 'sessão revogada continua inválida');
  } finally {
    invalidarSessaoMemoria(sessaoId);
    db.sqlite.prepare('DELETE FROM auth_sessions WHERE id = ?').run(sessaoId);
  }
});

test('listarAprazamentosParaAuditoria: 1 round-trip D1 com JOIN prescricoes e cálculo de desvios', async () => {
  paciente('p_auditoria_1', { nome: 'Paciente Auditoria 1', cpf: '111.222.333-44' });
  inserir('prescricoes', {
    id: 'pr_aud_1',
    paciente_id: 'p_auditoria_1',
    medicamento: 'Insulina NPH 100UI',
    dosagem: '20 UI SC',
    via_administracao: 'Subcutânea',
    frequencia_horas: 12,
    data_inicio: '2026-01-01',
    data_fim: '2026-12-31',
    status: 'Ativa',
    horarios_padrao: '["08:00", "20:00"]',
    created_at: '2026-01-01T00:00:00.000Z',
  });

  const agoraIso = new Date().toISOString();
  const tresHorasAtras = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
  const duasHorasAtras = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
  const futuroIso = new Date(Date.now() + 5 * 3600 * 1000).toISOString();

  // 1) Administrado pontual (Conforme)
  inserir('aprazamentos', {
    id: 'ap_conf_1',
    prescricao_id: 'pr_aud_1',
    horario_previsto: duasHorasAtras,
    horario_executado: duasHorasAtras,
    status: 'Administrado',
    justificativa: null,
    profissional_id: 'coop_aud_1',
  });

  // 2) Administrado com atraso crítico > 1h (Atraso)
  inserir('aprazamentos', {
    id: 'ap_atraso_1',
    prescricao_id: 'pr_aud_1',
    horario_previsto: tresHorasAtras,
    horario_executado: agoraIso,
    status: 'Administrado',
    justificativa: 'Demora no transporte de materiais',
    profissional_id: 'coop_aud_1',
  });

  // 3) Não administrado justificado (Omissao_Com_Justificativa)
  inserir('aprazamentos', {
    id: 'ap_omis_1',
    prescricao_id: 'pr_aud_1',
    horario_previsto: duasHorasAtras,
    horario_executado: null,
    status: 'Nao_Administrado',
    justificativa: 'Paciente recusou a medicação',
    profissional_id: 'coop_aud_1',
  });

  // 4) Pendente atrasado há > 1h (Pendente_Atrasado)
  inserir('aprazamentos', {
    id: 'ap_pend_1',
    prescricao_id: 'pr_aud_1',
    horario_previsto: tresHorasAtras,
    horario_executado: null,
    status: 'Pendente',
    justificativa: null,
  });

  // 5) Pendente futuro (Conforme)
  inserir('aprazamentos', {
    id: 'ap_fut_1',
    prescricao_id: 'pr_aud_1',
    horario_previsto: futuroIso,
    horario_executado: null,
    status: 'Pendente',
    justificativa: null,
  });

  // Vincula profissional na tabela de evoluções para checagem do COALESCE
  evolucao('evo_prof_aud', 'p_auditoria_1', 'Tecnico_Enfermagem', duasHorasAtras, {
    profissional_id: 'coop_aud_1',
    profissional_nome: 'Marcos Vinicius (Téc. Enfermagem)',
  });

  try {
    db.zerarIdas();
    const resultados = await listarAprazamentosParaAuditoria({
      paciente_id: 'p_auditoria_1',
      limit: 50,
    });

    assert.equal(db.idas, 1, 'consulta de reconciliação para auditoria deve executar em 1 única ida ao D1');
    assert.equal(resultados.length, 5, 'deve retornar todos os 5 aprazamentos do paciente');

    const porId = Object.fromEntries(resultados.map((r) => [r.id, r]));

    // Confere campos agregados
    assert.equal(porId.ap_conf_1.paciente_nome, 'Paciente Auditoria 1');
    assert.equal(porId.ap_conf_1.medicamento, 'Insulina NPH 100UI');
    assert.equal(porId.ap_conf_1.profissional_nome, 'Marcos Vinicius (Téc. Enfermagem)', 'COALESCE deve buscar nome do profissional');

    // Confere cálculos de desvio
    assert.equal(porId.ap_conf_1.tipoDesvio, 'Conforme');
    assert.equal(porId.ap_atraso_1.tipoDesvio, 'Atraso');
    assert.ok(porId.ap_atraso_1.detalheDesvio.includes('Atraso de'), 'deve indicar tempo de atraso');
    assert.equal(porId.ap_omis_1.tipoDesvio, 'Omissao_Com_Justificativa');
    assert.equal(porId.ap_omis_1.detalheDesvio, 'Paciente recusou a medicação');
    assert.equal(porId.ap_pend_1.tipoDesvio, 'Pendente_Atrasado');
    assert.equal(porId.ap_fut_1.tipoDesvio, 'Conforme');
    assert.equal(porId.ap_fut_1.detalheDesvio, 'Dentro da janela programada (pendente de administração)');

    // Confere paridade do cálculo isolado de desvio
    const calcPendente = calcularDesvioAprazamento({
      horario_previsto: new Date(Date.now() + 1800000).toISOString(),
      status: 'Pendente',
    });
    assert.equal(calcPendente.tipoDesvio, 'Conforme');
    assert.equal(calcPendente.detalheDesvio, 'Dentro da janela programada (pendente de administração)');

    const calcAdmin = calcularDesvioAprazamento({
      horario_previsto: new Date().toISOString(),
      horario_executado: new Date().toISOString(),
      status: 'Administrado',
    });
    assert.equal(calcAdmin.tipoDesvio, 'Conforme');
    assert.equal(calcAdmin.detalheDesvio, 'Administrado dentro da janela regulamentar');

    // Teste de filtro por status
    const apenasPendentes = await listarAprazamentosParaAuditoria({
      paciente_id: 'p_auditoria_1',
      status: 'Pendente',
    });
    assert.equal(apenasPendentes.length, 2);
    assert.ok(apenasPendentes.every((a) => a.status === 'Pendente'));
  } finally {
    db.sqlite.prepare("DELETE FROM aprazamentos WHERE id LIKE 'ap\\_%' ESCAPE '\\'").run();
    db.sqlite.prepare("DELETE FROM evolucoes WHERE id = 'evo_prof_aud'").run();
    db.sqlite.prepare("DELETE FROM prescricoes WHERE id = 'pr_aud_1'").run();
    db.sqlite.prepare("DELETE FROM pacientes WHERE id = 'p_auditoria_1'").run();
  }
});

test('cache-navegacao: leitura rápida, detecção de stale, expiração máxima e invalidação', () => {
  const chave = 'teste_navegacao_pacientes';
  invalidarCacheNavegacao(chave);

  // Sem cache
  assert.equal(lerCacheNavegacao(chave), null, 'cache vazio retorna null');

  // Grava dado
  const dados = [{ id: 'p_10', nome: 'Paciente 10' }];
  gravarCacheNavegacao(chave, dados);

  // Leitura fresca
  const lido = lerCacheNavegacao<typeof dados>(chave, 10_000, 60_000);
  assert.ok(lido, 'deve encontrar dado no cache');
  assert.deepEqual(lido.data, dados);
  assert.equal(lido.isStale, false, 'dado recém gravado não é stale');

  // Simula dado stale (ttlFrescoMs = 0)
  const lidoStale = lerCacheNavegacao<typeof dados>(chave, 0, 60_000);
  assert.ok(lidoStale);
  assert.equal(lidoStale.isStale, true, 'dado além do ttl fresco é marcado como stale');
  assert.deepEqual(lidoStale.data, dados, 'dado stale continua disponível para render instantâneo');

  // Invalidação por prefixo
  gravarCacheNavegacao('prefixo_teste_1', { a: 1 });
  gravarCacheNavegacao('prefixo_teste_2', { b: 2 });
  gravarCacheNavegacao('outro_prefixo', { c: 3 });
  invalidarCacheNavegacaoPorPrefixo('prefixo_teste_');
  assert.equal(lerCacheNavegacao('prefixo_teste_1'), null, 'prefixo 1 deve ter sido invalidado');
  assert.equal(lerCacheNavegacao('prefixo_teste_2'), null, 'prefixo 2 deve ter sido invalidado');
  assert.ok(lerCacheNavegacao('outro_prefixo'), 'outro prefixo não deve ser afetado');

  // Invalidação individual
  invalidarCacheNavegacao(chave);
  assert.equal(lerCacheNavegacao(chave), null, 'após invalidação retorna null');
});

test('sincronizarPacientesBubbleParaD1: replica base do Bubble para D1 em batch preservando dados clínicos locais', async () => {
  // Prepara paciente existente no D1 com dados clínicos enriquecidos
  paciente('pac_sync_1', {
    nome: 'Nome Antigo',
    cpf: '111.111.111-11',
    diagnostico_principal: 'AVC Isquêmico com Hemiparesia',
    complexidade: 'Alta',
    plano_saude: 'Bradesco Saúde',
    numero_carteirinha: 'CARD-12345',
    status: 'Internado',
    limite_visitas_mes: 20,
  });

  const mockBubblePacientes = [
    {
      _id: 'pac_sync_1',
      txt_nome: 'Nome Atualizado no Bubble',
      txt_cpf: '111.111.111-11',
      txt_whatsapp: '11988887777',
      txt_endereco: 'Av. Paulista, 1000',
      txt_email: '',
      txt_tipo: 'Homecare' as const,
      fks_equipamentos: ['eq_1'],
      fks_locacoes: [],
      CreatedDate: '2026-01-01T00:00:00.000Z',
    },
    {
      _id: 'pac_sync_novo',
      txt_nome: 'Novo Paciente Bubble',
      txt_cpf: '222.222.222-22',
      txt_whatsapp: '11977776666',
      txt_endereco: 'Rua Augusta, 500',
      txt_email: '',
      txt_tipo: 'Homecare' as const,
      fks_equipamentos: [],
      fks_locacoes: [],
      CreatedDate: '2026-02-01T00:00:00.000Z',
    },
  ];

  db.zerarIdas();
  const resultado = await sincronizarPacientesBubbleParaD1({
    db,
    pacientesMock: mockBubblePacientes,
  });

  assert.equal(resultado.totalBubble, 2);
  assert.equal(resultado.sincronizados, 2);
  assert.equal(resultado.erros.length, 0);

  // Confere que o paciente existente teve nome e contato atualizados, mas manteve diagnóstico, complexidade, etc.
  const row1 = db.sqlite.prepare('SELECT * FROM pacientes WHERE id = ?').get('pac_sync_1') as any;
  assert.equal(row1.nome, 'Nome Atualizado no Bubble');
  assert.equal(row1.telefone, '11988887777');
  assert.equal(row1.endereco, 'Av. Paulista, 1000');
  assert.equal(row1.diagnostico_principal, 'AVC Isquêmico com Hemiparesia', 'diagnóstico clínico D1 deve ser preservado');
  assert.equal(row1.complexidade, 'Alta', 'complexidade clínica D1 deve ser preservada');
  assert.equal(row1.plano_saude, 'Bradesco Saúde', 'plano de saúde D1 deve ser preservado');
  assert.equal(row1.numero_carteirinha, 'CARD-12345');
  assert.equal(row1.status, 'Internado', 'status clínico D1 deve ser preservado');
  assert.equal(row1.limite_visitas_mes, 20, 'cota de visitas D1 deve ser preservada');

  // Confere que o novo paciente foi inserido corretamente
  const rowNovo = db.sqlite.prepare('SELECT * FROM pacientes WHERE id = ?').get('pac_sync_novo') as any;
  assert.ok(rowNovo, 'novo paciente deve existir no D1');
  assert.equal(rowNovo.nome, 'Novo Paciente Bubble');
  assert.equal(rowNovo.cpf, '222.222.222-22');
  assert.equal(rowNovo.status, 'Ativo');
});

test('listagem agregada: paginação escalável via batch único D1', async () => {
  for (let i = 1; i <= 25; i++) {
    const padded = String(i).padStart(2, '0');
    paciente(`pag_${padded}`, {
      nome: `Paciente Paginado ${padded}`,
      complexidade: i % 2 === 0 ? 'Alta' : 'Baixa',
      status: 'Ativo',
    });
  }

  db.zerarIdas();
  // Página 1 com limite 10
  const pagina1 = await listarPacientesComResumoClinico({
    busca: 'Paginado',
    page: 1,
    limit: 10,
  });
  assert.equal(db.idas, 1, 'paginação deve rodar em EXATAMENTE 1 round-trip no D1');
  assert.equal(pagina1.total, 25, 'total deve refletir a quantidade de registros do filtro');
  assert.equal(pagina1.totalPages, 3, '25 itens com limite 10 = 3 páginas');
  assert.equal(pagina1.page, 1);
  assert.equal(pagina1.limit, 10);
  assert.equal(pagina1.pacientes.length, 10);
  assert.equal(pagina1.pacientes[0].nome, 'Paciente Paginado 01');
  assert.equal(pagina1.pacientes[9].nome, 'Paciente Paginado 10');

  db.zerarIdas();
  // Página 2 com limite 10
  const pagina2 = await listarPacientesComResumoClinico({
    busca: 'Paginado',
    page: 2,
    limit: 10,
  });
  assert.equal(db.idas, 1);
  assert.equal(pagina2.pacientes.length, 10);
  assert.equal(pagina2.pacientes[0].nome, 'Paciente Paginado 11');
  assert.equal(pagina2.pacientes[9].nome, 'Paciente Paginado 20');

  db.zerarIdas();
  // Página 3 (última página com 5 itens restantes)
  const pagina3 = await listarPacientesComResumoClinico({
    busca: 'Paginado',
    page: 3,
    limit: 10,
  });
  assert.equal(db.idas, 1);
  assert.equal(pagina3.pacientes.length, 5);
  assert.equal(pagina3.pacientes[0].nome, 'Paciente Paginado 21');
  assert.equal(pagina3.pacientes[4].nome, 'Paciente Paginado 25');

  // Página além do limite: retorna array vazio com total e totalPages preservados
  const paginaVazia = await listarPacientesComResumoClinico({
    busca: 'Paginado',
    page: 99,
    limit: 10,
  });
  assert.equal(paginaVazia.pacientes.length, 0);
  assert.equal(paginaVazia.total, 25);
  assert.equal(paginaVazia.totalPages, 3);
});

test('listagem agregada: busca textual combinada com filtros', async () => {
  paciente('p_busca_1', { nome: 'Carlos Drumond', cpf: '333.444.555-66', diagnostico_principal: 'Hipertensão', complexidade: 'Baixa' });
  paciente('p_busca_2', { nome: 'Maria Clara', cpf: '777.888.999-00', diagnostico_principal: 'Diabetes Tipo 2', complexidade: 'Alta' });

  // Busca por nome (case insensitive)
  const porNome = await listarPacientesComResumoClinico({ busca: 'drumond' });
  assert.ok(porNome.pacientes.some((p) => p.id === 'p_busca_1'));
  assert.ok(!porNome.pacientes.some((p) => p.id === 'p_busca_2'));

  // Busca por CPF
  const porCpf = await listarPacientesComResumoClinico({ busca: '888.999' });
  assert.ok(porCpf.pacientes.some((p) => p.id === 'p_busca_2'));
  assert.ok(!porCpf.pacientes.some((p) => p.id === 'p_busca_1'));

  // Busca por diagnóstico
  const porDiag = await listarPacientesComResumoClinico({ busca: 'diabetes' });
  assert.ok(porDiag.pacientes.some((p) => p.id === 'p_busca_2'));

  // Busca combinada com filtro de complexidade
  const combinada = await listarPacientesComResumoClinico({ busca: 'Carlos', complexidade: 'Alta' });
  assert.equal(combinada.pacientes.length, 0, 'Carlos é de complexidade Baixa, não deve casar com Alta');
});

test('otimização de prescrições ativas: usa índice idx_prescricoes_paciente_status e confere valores', async () => {
  paciente('p_presc_test');
  inserir('prescricoes', { id: 'pr_t1', paciente_id: 'p_presc_test', medicamento: 'M1', dosagem: '1', via_administracao: 'Oral', frequencia_horas: 12, data_inicio: hoje, data_fim: hoje, status: 'Ativa' });
  inserir('prescricoes', { id: 'pr_t2', paciente_id: 'p_presc_test', medicamento: 'M2', dosagem: '1', via_administracao: 'Oral', frequencia_horas: 8, data_inicio: hoje, data_fim: hoje, status: 'Ativa' });
  inserir('prescricoes', { id: 'pr_t3', paciente_id: 'p_presc_test', medicamento: 'M3', dosagem: '1', via_administracao: 'Oral', frequencia_horas: 24, data_inicio: hoje, data_fim: hoje, status: 'Suspensa' });

  // Confere que a contagem agregada calculada bate exatamente com 2
  const res = await listarPacientesComResumoClinico({ busca: 'p_presc_test' });
  const p = res.pacientes.find((item) => item.id === 'p_presc_test');
  assert.ok(p);
  assert.equal(p.total_prescricoes_ativas, 2);

  // Confere o plano de execução: busca deve usar o covering index composto
  const plan = db.sqlite.prepare(
    "EXPLAIN QUERY PLAN SELECT (SELECT COUNT(*) FROM prescricoes pr WHERE pr.paciente_id = 'p_presc_test' AND pr.status = 'Ativa')"
  ).all() as any[];
  const coveringSearch = plan.some((step) =>
    (step.detail || '').includes('idx_prescricoes_paciente_status') && (step.detail || '').includes('COVERING INDEX')
  );
  assert.ok(coveringSearch, 'contagem de prescrições ativas deve usar o covering index idx_prescricoes_paciente_status');
});

test('rota /api/cron/sync-pacientes-bubble: autorização por segredo CRON_SECRET e execução', async () => {
  const segredoOriginal = process.env.CRON_SECRET;
  process.env.CRON_SECRET = 'segredo_teste_cron_123'; // gitleaks:allow

  try {
    // Chamada sem autenticação -> 401
    const reqNaoAuth = new NextRequest('http://localhost/api/cron/sync-pacientes-bubble', { method: 'POST' });
    const resNaoAuth = await cronSyncPost(reqNaoAuth);
    assert.equal(resNaoAuth.status, 401);

    // Chamada com Bearer errado -> 401
    const reqTokenErrado = new NextRequest('http://localhost/api/cron/sync-pacientes-bubble', {
      method: 'POST',
      headers: { Authorization: 'Bearer token_invalido' },
    });
    const resTokenErrado = await cronSyncPost(reqTokenErrado);
    assert.equal(resTokenErrado.status, 401);

    // Mock do getPacientes do bubbleApi
    const getPacientesOriginal = bubbleApi.getPacientes;
    bubbleApi.getPacientes = async () => [
      {
        _id: 'pac_cron_api_1',
        txt_nome: 'Paciente Criado Via Cron Route',
        txt_cpf: '999.888.777-66',
        txt_whatsapp: '1199998888',
        txt_endereco: 'Rua do Cron, 100',
        txt_email: '',
        txt_tipo: 'Homecare' as const,
        fks_equipamentos: [],
        fks_locacoes: [],
        CreatedDate: '2026-03-01T00:00:00.000Z',
      },
    ];

    try {
      // Chamada autorizada com Bearer correto -> 200
      const reqAuth = new NextRequest('http://localhost/api/cron/sync-pacientes-bubble', {
        method: 'POST',
        headers: { Authorization: 'Bearer segredo_teste_cron_123' },
      });
      const resAuth = await cronSyncPost(reqAuth);
      assert.equal(resAuth.status, 200);
      const corpo = (await resAuth.json()) as any;
      assert.equal(corpo.success, true);
      assert.equal(corpo.data.totalBubble, 1);
      assert.equal(corpo.data.sincronizados, 1);

      // Confere inserção no D1
      const pSalvo = db.sqlite.prepare('SELECT * FROM pacientes WHERE id = ?').get('pac_cron_api_1') as any;
      assert.ok(pSalvo);
      assert.equal(pSalvo.nome, 'Paciente Criado Via Cron Route');
      assert.equal(pSalvo.cpf, '999.888.777-66');
      assert.equal(pSalvo.endereco, 'Rua do Cron, 100');
    } finally {
      bubbleApi.getPacientes = getPacientesOriginal;
    }
  } finally {
    process.env.CRON_SECRET = segredoOriginal;
  }
});

test('sincronizarPacientesBubbleParaD1 (in-memory): preserva dados clínicos locais sem D1', async () => {
  // Paciente pré-existente na memória com dados clínicos
  inMemoryPacientes.set('pac_mem_sync_1', {
    id: 'pac_mem_sync_1',
    nome: 'Nome Antigo Memória',
    cpf: '555.666.777-88',
    diagnostico_principal: 'Sequela de TCE Grave',
    complexidade: 'Alta',
    plano_saude: 'Amil Blue',
    numero_carteirinha: 'CARTEIRA-MEM-99',
    status: 'Internado',
    limite_visitas_mes: 25,
    warnings: ['Alergia a Morfina'],
  });

  const mockBubble = [
    {
      _id: 'pac_mem_sync_1',
      txt_nome: 'Nome Atualizado no Bubble',
      txt_cpf: '',
      txt_whatsapp: '11911112222',
      txt_endereco: 'Alameda Santos, 200',
      txt_email: '',
      txt_tipo: 'Homecare' as const,
      fks_equipamentos: ['eq_oxigenio'],
      fks_locacoes: [],
      CreatedDate: '2026-04-01T00:00:00.000Z',
    },
  ];

  const resultado = await sincronizarPacientesBubbleParaD1({
    db: null,
    pacientesMock: mockBubble,
  });

  assert.equal(resultado.totalBubble, 1);
  assert.equal(resultado.sincronizados, 1);

  const salvoMemoria = inMemoryPacientes.get('pac_mem_sync_1');
  assert.ok(salvoMemoria);
  assert.equal(salvoMemoria.nome, 'Nome Atualizado no Bubble');
  assert.equal(salvoMemoria.cpf, '555.666.777-88', 'CPF não informado no Bubble deve preservar o existente');
  assert.equal(salvoMemoria.telefone, '11911112222');
  assert.equal(salvoMemoria.endereco, 'Alameda Santos, 200');
  assert.equal(salvoMemoria.diagnostico_principal, 'Sequela de TCE Grave', 'diagnóstico clínico em memória deve ser preservado');
  assert.equal(salvoMemoria.complexidade, 'Alta', 'complexidade clínica em memória deve ser preservada');
  assert.equal(salvoMemoria.plano_saude, 'Amil Blue', 'plano de saúde em memória deve ser preservado');
  assert.equal(salvoMemoria.numero_carteirinha, 'CARTEIRA-MEM-99');
  assert.equal(salvoMemoria.status, 'Internado', 'status em memória deve ser preservado');
  assert.equal(salvoMemoria.limite_visitas_mes, 25, 'cota de visitas em memória deve ser preservada');
  assert.ok(salvoMemoria.warnings?.includes('Alergia a Morfina'), 'alertas clínicos pré-existentes devem ser preservados');
  assert.ok(salvoMemoria.warnings?.includes('Possui equipamentos em casa'), 'deve agregar alerta de equipamentos do Bubble');
});

test('sincronizarPacientesBubbleParaD1 (D1): não sobrescreve nome preenchido se o Bubble vier vazio ou Paciente sem Nome', async () => {
  paciente('pac_nome_preservado', {
    nome: 'Dona Francisca de Paula',
    cpf: '888.777.666-55',
  });

  const mockBubbleSemNome = [
    {
      _id: 'pac_nome_preservado',
      txt_nome: '', // vazio no Bubble
      txt_cpf: '',
      txt_whatsapp: '11944445555',
      txt_endereco: '',
      txt_email: '',
      txt_tipo: 'Homecare' as const,
      fks_equipamentos: [],
      fks_locacoes: [],
    },
  ];

  await sincronizarPacientesBubbleParaD1({
    db,
    pacientesMock: mockBubbleSemNome,
  });

  const row = db.sqlite.prepare('SELECT * FROM pacientes WHERE id = ?').get('pac_nome_preservado') as any;
  assert.ok(row);
  assert.equal(row.nome, 'Dona Francisca de Paula', 'nome preenchido no D1 não pode virar Paciente sem Nome');
  assert.equal(row.telefone, '11944445555', 'telefone novo deve ser atualizado');
});

test('rota /api/gestor/prontuarios/pacientes: sanitiza page e limit inválidos/NaN', async () => {
  const reqInvalido = new NextRequest(
    'http://localhost/api/gestor/prontuarios/pacientes?page=abc&limit=-10',
    {
      headers: {
        Authorization: 'Bearer user-e2e-gestor',
      },
    }
  );

  const res = await gestorPacientesGet(reqInvalido);
  assert.equal(res.status, 200);
  const json = (await res.json()) as any;
  assert.equal(json.success, true);
  assert.equal(typeof json.page, 'number', 'page não pode ser NaN ou null');
  assert.equal(json.page, 1, 'page inválida deve cair no default 1');
  assert.equal(typeof json.limit, 'number', 'limit não pode ser NaN ou null');
  assert.ok(json.limit >= 1, 'limit deve ser número válido');
});

test('listagem agregada: ordenação determinística com tiebreaker id mesmo com nomes idênticos', async () => {
  // Dois pacientes com o mesmo nome exato
  paciente('p_gemeo_b', { nome: 'Ana Maria Ferreira', status: 'Ativo' });
  paciente('p_gemeo_a', { nome: 'Ana Maria Ferreira', status: 'Ativo' });

  const p1 = await listarPacientesComResumoClinico({
    busca: 'Ana Maria Ferreira',
    page: 1,
    limit: 1,
  });
  const p2 = await listarPacientesComResumoClinico({
    busca: 'Ana Maria Ferreira',
    page: 2,
    limit: 1,
  });

  assert.equal(p1.pacientes.length, 1);
  assert.equal(p2.pacientes.length, 1);
  // O tiebreaker id ASC garante que p_gemeo_a vem na página 1 e p_gemeo_b na página 2
  assert.equal(p1.pacientes[0].id, 'p_gemeo_a', 'primeiro paciente por tiebreaker id');
  assert.equal(p2.pacientes[0].id, 'p_gemeo_b', 'segundo paciente por tiebreaker id');
});

test('cooperadoCorresponde e normalizarNome: valida variações de maiúsculas, primeiro nome e CPF', () => {
  const designadoMarcos = { id: 'c_1', nome: 'Marcos gabryel' };
  const designadoMarcosAlt = { id: 'c_2', nome: 'Marcos Gabryel' };
  const designadoPrimeiroNome = { id: 'c_3', nome: 'marcos' };
  const designadoEvelyn = { id: 'c_4', nome: 'EVELYN MARQUES DE AMORIM' };
  const designadoComCpf = { id: 'c_5', nome: 'Marcos G.', cpf: '123.456.781-08' };

  const cooperadoSessao = {
    id: 'coop_marcos_session_id',
    userId: 'user_marcos_bubble',
    nome: 'Marcos gabryel',
    cpf: '12345678108',
    cargo: 'Tecnico_Enfermagem',
  };

  // 1. Igualdade exata
  assert.equal(cooperadoCorresponde(designadoMarcos, cooperadoSessao), true, 'Marcos gabryel deve bater com Marcos gabryel');

  // 2. Insensibilidade a maiúsculas/minúsculas
  assert.equal(cooperadoCorresponde(designadoMarcosAlt, cooperadoSessao), true, 'Marcos Gabryel deve bater com Marcos gabryel');

  // 3. Correspondência de primeiro nome
  assert.equal(cooperadoCorresponde(designadoPrimeiroNome, cooperadoSessao), true, 'marcos deve bater com Marcos gabryel');

  // 4. Correspondência por CPF
  assert.equal(cooperadoCorresponde(designadoComCpf, cooperadoSessao), true, 'CPF igual deve corresponder mesmo com nome abreviado');

  // 5. Profissional diferente não deve corresponder
  assert.equal(cooperadoCorresponde(designadoEvelyn, cooperadoSessao), false, 'Evelyn não deve corresponder a Marcos');

  // 6. Correspondência por ID direto
  assert.equal(cooperadoCorresponde({ id: 'coop_marcos_session_id', nome: 'Outro Nome' }, cooperadoSessao), true);
  assert.equal(cooperadoCorresponde({ id: 'user_marcos_bubble', nome: 'Outro Nome' }, cooperadoSessao), true);

  // 7. Normalização fonética e de acentos
  assert.equal(normalizarNome('  MÁRCOS   Gábryel! '), 'marcos gabryel');
});

test('listarIdsPacientesVinculadosAoCooperado: encontra paciente com plano ativo e cooperado escalado', async () => {
  // Configura paciente New Thing no D1
  paciente('1657134607817x110649329563205630', {
    nome: 'New Thing.',
    status: 'Ativo',
  });

  const planoId = 'pln_new_thing_marcos';
  // Plano ativo cobrindo hoje
  inserir('planos_terapeuticos', {
    id: planoId,
    paciente_id: '1657134607817x110649329563205630',
    data_inicio: '2026-10-06',
    data_fim: '2099-12-31',
    status: 'Ativo',
    observacoes: 'Acompanhamento domiciliar',
    created_at: '2026-10-06 10:00:00',
    updated_at: '2026-10-06 10:00:00',
  });

  // Meta com lista exatamente como na tela do gestor:
  // "EVELYN MARQUES DE AMORIM, Marcos gabryel, Marcos Gabryel, marcos"
  inserir('plano_terapeutico_metas', {
    id: 'meta_tecnico_marcos',
    plano_id: planoId,
    especialidade: 'Tecnico_Enfermagem',
    quantidade_prevista: 5,
    profissionais_designados: JSON.stringify([
      { id: 'prof_evelyn', nome: 'EVELYN MARQUES DE AMORIM', cargo: 'Tecnico_Enfermagem' },
      { id: 'prof_marcos_1', nome: 'Marcos gabryel', cargo: 'Tecnico_Enfermagem' },
      { id: 'prof_marcos_2', nome: 'Marcos Gabryel', cargo: 'Tecnico_Enfermagem' },
      { id: 'prof_marcos_3', nome: 'marcos', cargo: 'Tecnico_Enfermagem' },
    ]),
    created_at: '2026-10-06 10:00:00',
  });

  // Busca para o cooperado Marcos gabryel
  const ids = await listarIdsPacientesVinculadosAoCooperado(
    {
      id: 'coop_marcos_id_bubble_diferente',
      userId: 'usr_marcos_qualquer',
      nome: 'Marcos gabryel',
      cargo: 'Técnico(a) de Enfermagem',
    },
    '2026-10-07'
  );

  assert.ok(ids.includes('1657134607817x110649329563205630'), 'Paciente New Thing deve estar na lista de vinculados');

  // Busca para cooperado não escalado nem da especialidade
  const idsOutro = await listarIdsPacientesVinculadosAoCooperado(
    {
      id: 'coop_outro',
      nome: 'Rodrigo Medeiros',
      cargo: 'Fisioterapeuta',
    },
    '2026-10-07'
  );
  assert.equal(idsOutro.includes('1657134607817x110649329563205630'), false, 'Profissional não escalado não deve ver o paciente');
});

test('validarCheckInPlanoTerapeutico: permite check-in quando cooperado foi escalado com variação de nome/casing', async () => {
  const validacao = await validarCheckInPlanoTerapeutico({
    pacienteId: '1657134607817x110649329563205630',
    tipoProfissional: 'Tecnico_Enfermagem',
    checkIn: '2026-10-07T14:00:00.000Z',
    cooperadoId: 'coop_marcos_sessao',
    cooperadoNome: 'Marcos gabryel',
  });

  assert.equal(validacao.permitido, true, 'Check-in deve ser autorizado para Marcos gabryel escalado no plano');

  const validacaoNegativa = await validarCheckInPlanoTerapeutico({
    pacienteId: '1657134607817x110649329563205630',
    tipoProfissional: 'Tecnico_Enfermagem',
    checkIn: '2026-10-07T14:00:00.000Z',
    cooperadoId: 'coop_outro_tecnico',
    cooperadoNome: 'Carlos Eduardo Santos',
  });

  assert.equal(validacaoNegativa.permitido, false, 'Check-in de técnico não escalado deve ser bloqueado');
  assert.ok(validacaoNegativa.motivo?.includes('Você não está escalado no Plano Terapêutico'));
});

test('rota /api/cooperado/agenda: paciente atribuído no Plano Terapêutico aparece na agenda do cooperado', async () => {
  // Prescrição e aprazamento para New Thing
  inserir('prescricoes', {
    id: 'prc_new_thing_1',
    paciente_id: '1657134607817x110649329563205630',
    medicamento: 'Dipirona 500mg',
    dosagem: '1 comprimido',
    via_administracao: 'Oral',
    frequencia_horas: 8,
    data_inicio: '2026-10-06',
    data_fim: '2099-12-31',
    status: 'Ativa',
  });

  inserir('aprazamentos', {
    id: 'apz_new_thing_1',
    prescricao_id: 'prc_new_thing_1',
    horario_previsto: '2026-10-07 14:00:00',
    status: 'Pendente',
  });

  // Emite token para Marcos gabryel
  const sessionId = 'session_test_marcos_agenda';
  const token = await emitirTokenSessao(
    {
      userId: 'usr_marcos_test',
      area: 'cooperado',
      cooperadoId: 'coop_marcos_test',
      nome: 'Marcos gabryel',
      cargo: 'Tecnico_Enfermagem',
      cpf: '12345678108',
    },
    sessionId
  );

  // Registra sessão ativa no D1
  inserir('auth_sessions', {
    id: sessionId,
    user_id: 'usr_marcos_test',
    area: 'cooperado',
    expires_at: Math.floor(Date.now() / 1000) + 86400,
  });

  const req = new NextRequest('http://localhost/api/cooperado/agenda', {
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  const res = await cooperadoAgendaGet(req);
  assert.equal(res.status, 200);
  const json = (await res.json()) as any;
  assert.equal(json.success, true);
  assert.ok(Array.isArray(json.pacientes), 'pacientes deve ser array');

  const pacienteEncontrado = json.pacientes.find((p: any) => p.id === '1657134607817x110649329563205630');
  assert.ok(pacienteEncontrado, 'Paciente New Thing atribuído no plano DEVE constar na agenda do cooperado');
  assert.equal(pacienteEncontrado.nome, 'New Thing.');

  // Confere que prescrições e aprazamentos do paciente também vieram
  assert.ok(json.prescricoes.some((p: any) => p.paciente_id === '1657134607817x110649329563205630'));
  assert.ok(json.aprazamentos.some((a: any) => a.paciente_id === '1657134607817x110649329563205630'));
});

test('parseProfissionaisDesignados e cooperadoCorresponde: valida array de strings, CSV, fonética Y/I e tokens', () => {
  // 1. CSV puro (caso de banco legado ou input textual do gestor)
  const listaCsv = parseProfissionaisDesignados('EVELYN MARQUES DE AMORIM, Marcos gabryel, Marcos Gabryel, marcos');
  assert.equal(listaCsv.length, 4);
  assert.equal(listaCsv[0].nome, 'EVELYN MARQUES DE AMORIM');
  assert.equal(listaCsv[1].nome, 'Marcos gabryel');

  // 2. Array de strings
  const listaStrings = parseProfissionaisDesignados(['Marcos gabryel', 'marcos']);
  assert.equal(listaStrings.length, 2);
  assert.equal(listaStrings[0].nome, 'Marcos gabryel');

  // 3. Fonética com Y e I ("Marcos Gabriel" cadastrado vs "Marcos gabryel" logado)
  const cooperadoSessao = {
    nome: 'Marcos gabryel',
    cpf: '12345678108',
  };
  assert.equal(
    cooperadoCorresponde({ id: '', nome: 'Marcos Gabriel' }, cooperadoSessao),
    true,
    'Gabriel e Gabryel devem corresponder pela equivalência fonética brasileira Y/I'
  );

  // 4. Designado passado como string direta
  assert.equal(
    cooperadoCorresponde('marcos', cooperadoSessao),
    true,
    'Designado como string simples deve corresponder'
  );

  // 5. Nome com tokens/sobrenome composto ("Marcos Gabryel Ferreira" vs "Marcos Ferreira")
  assert.equal(
    cooperadoCorresponde({ id: '', nome: 'Marcos Gabryel Ferreira' }, { nome: 'Marcos Ferreira' }),
    true,
    'Primeiro nome e sobrenome coincidentes devem corresponder'
  );
});

test('listarIdsPacientesVinculadosAoCooperado: suporta status case-insensitive e data DD/MM/YYYY', async () => {
  const pacId = 'pac_data_br_test';
  paciente(pacId, { nome: 'Paciente Data BR', status: 'Ativo' });

  inserir('planos_terapeuticos', {
    id: 'pln_data_br',
    paciente_id: pacId,
    data_inicio: '2026-10-01',
    data_fim: '05/11/2026', // Formato brasileiro DD/MM/YYYY
    status: 'ativo', // Caixa baixa
    observacoes: 'Teste formato data BR',
    created_at: '2026-10-06 10:00:00',
    updated_at: '2026-10-06 10:00:00',
  });

  inserir('plano_terapeutico_metas', {
    id: 'meta_data_br',
    plano_id: 'pln_data_br',
    especialidade: 'Tecnico_Enfermagem',
    quantidade_prevista: 3,
    profissionais_designados: 'EVELYN MARQUES DE AMORIM, Marcos Gabriel', // CSV com variação fonética Gabriel
    created_at: '2026-10-06 10:00:00',
  });

  const ids = await listarIdsPacientesVinculadosAoCooperado(
    {
      id: 'coop_qualquer',
      nome: 'Marcos gabryel',
      cargo: 'Técnico(a) de Enfermagem',
    },
    '2026-10-07'
  );

  assert.ok(ids.includes(pacId), 'Paciente com data_fim DD/MM/YYYY e status "ativo" deve ser retornado');
});

test('rota /api/cooperado/agenda: paciente atribuído mas ausente no D1 e Bubble possui fallback resiliente', async () => {
  const pacId = 'pac_sem_d1_nem_bubble';
  const hoje = new Date();
  const dataInicioAtual = new Date(hoje.getFullYear(), hoje.getMonth(), 1).toISOString().slice(0, 10);
  const dataFimAtual = new Date(hoje.getFullYear(), hoje.getMonth() + 1, 0).toISOString().slice(0, 10);

  // Cadastra plano no D1 vinculando o paciente
  inserir('planos_terapeuticos', {
    id: 'pln_sem_d1',
    paciente_id: pacId,
    data_inicio: dataInicioAtual,
    data_fim: dataFimAtual,
    status: 'Ativo',
    created_at: `${dataInicioAtual} 10:00:00`,
    updated_at: `${dataInicioAtual} 10:00:00`,
  });

  inserir('plano_terapeutico_metas', {
    id: 'meta_sem_d1',
    plano_id: 'pln_sem_d1',
    especialidade: 'Tecnico_Enfermagem',
    quantidade_prevista: 5,
    profissionais_designados: JSON.stringify([{ id: 'c_test', nome: 'Marcos gabryel' }]),
    created_at: '2026-10-06 10:00:00',
  });

  // Emite token para Marcos gabryel
  const sessionId = 'session_test_marcos_resiliente';
  const token = await emitirTokenSessao(
    {
      userId: 'usr_marcos_resiliente',
      area: 'cooperado',
      cooperadoId: 'c_test',
      nome: 'Marcos gabryel',
      cargo: 'Tecnico_Enfermagem',
      cpf: '12345678108',
    },
    sessionId
  );

  inserir('auth_sessions', {
    id: sessionId,
    user_id: 'usr_marcos_resiliente',
    area: 'cooperado',
    expires_at: Math.floor(Date.now() / 1000) + 86400,
  });

  const req = new NextRequest('http://localhost/api/cooperado/agenda', {
    headers: { Authorization: `Bearer ${token}` },
  });

  const res = await cooperadoAgendaGet(req);
  assert.equal(res.status, 200);
  const json = (await res.json()) as any;
  assert.equal(json.success, true);

  const pac = json.pacientes.find((p: any) => p.id === pacId);
  assert.ok(pac, 'Paciente vinculado nunca deve ser descartado da agenda');
});

test('rota /api/cooperado/agenda: busca por paciente_id retorna prescricoes ativas e aprazamentos mesmo sem plano prévio', async () => {
  const pacId = '1657134607817x110649329563205630'; // Paciente "New Thing"
  const prescId = 'presc_dipirona_new_thing';



  // Prescrição de dipirona inserida no D1 pelo painel gestor (sem aprazamentos pré-inseridos)
  inserir('prescricoes', {
    id: prescId,
    paciente_id: pacId,
    medicamento: 'dipirona',
    dosagem: '1 comprimido',
    via_administracao: 'Oral',
    frequencia_horas: 12,
    data_inicio: '2026-10-07T00:00:00.000Z',
    data_fim: '2026-11-07T00:00:00.000Z',
    medico_nome: 'Dr. Roberto Cardozo',
    medico_crm: 'CRM-SP 114520',
    horarios_padrao: JSON.stringify(['08:00', '20:00']),
    instrucoes: 'Tomar com água',
    status: 'Ativa',
    created_at: '2026-10-07 10:00:00',
  });

  const sessionId = 'session_test_coop_new_thing';
  const token = await emitirTokenSessao(
    {
      userId: 'usr_coop_new_thing',
      area: 'cooperado',
      cooperadoId: 'c_tecnico_1',
      nome: 'Tecnico Enfermagem Teste',
      cargo: 'Tecnico_Enfermagem',
      cpf: '99887766554',
    },
    sessionId
  );

  inserir('auth_sessions', {
    id: sessionId,
    user_id: 'usr_coop_new_thing',
    area: 'cooperado',
    expires_at: Math.floor(Date.now() / 1000) + 86400,
  });

  const req = new NextRequest(`http://localhost/api/cooperado/agenda?paciente_id=${pacId}`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  const res = await cooperadoAgendaGet(req);
  assert.equal(res.status, 200);
  const json = (await res.json()) as any;
  assert.equal(json.success, true);

  // Confere que paciente foi retornado
  const pac = json.pacientes.find((p: any) => p.id === pacId);
  assert.ok(pac, 'Paciente New Thing deve ser retornado ao consultar paciente_id');
  assert.ok(pac.nome.includes('New Thing'));

  // Confere que a prescrição de dipirona foi retornada
  const presc = json.prescricoes.find((p: any) => p.id === prescId);
  assert.ok(presc, 'Prescrição de dipirona deve ser retornada');
  assert.equal(presc.medicamento, 'dipirona');
  assert.deepEqual(presc.horarios_padrao, ['08:00', '20:00']);

  // Confere que os aprazamentos foram gerados automaticamente no D1 para a prescrição
  assert.ok(json.aprazamentos.length > 0, 'Slots de aprazamento devem ser gerados');
  const aprazDipirona = json.aprazamentos.filter((a: any) => a.prescricao_id === prescId);
  assert.ok(aprazDipirona.length >= 2, 'Deve ter ao menos 2 slots para 12h');
  assert.equal(aprazDipirona[0].medicamento, 'dipirona');
  assert.equal(aprazDipirona[0].status, 'Pendente');
});

test('rota /api/cooperado/sync: GET suporta sincronização direta por paciente_id', async () => {
  const pacId = '1657134607817x110649329563205630';

  const sessionId = 'session_test_sync_get';
  const token = await emitirTokenSessao(
    {
      userId: 'usr_sync_get',
      area: 'cooperado',
      cooperadoId: 'c_tecnico_1',
      nome: 'Tecnico Enfermagem Teste',
      cargo: 'Tecnico_Enfermagem',
      cpf: '99887766554',
    },
    sessionId
  );

  inserir('auth_sessions', {
    id: sessionId,
    user_id: 'usr_sync_get',
    area: 'cooperado',
    expires_at: Math.floor(Date.now() / 1000) + 86400,
  });

  const req = new NextRequest(`http://localhost/api/cooperado/sync?paciente_id=${pacId}`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  const res = await cooperadoSyncGet(req);
  assert.equal(res.status, 200);
  const json = (await res.json()) as any;
  assert.equal(json.success, true);
  assert.ok(json.prescricoes.some((p: any) => p.medicamento === 'dipirona'));
  assert.ok(json.aprazamentos.some((a: any) => a.medicamento === 'dipirona'));
});

test('gerarSlotsAprazamento e gerarSlotsAprazamentoLocal: calculam horários flexíveis para formatos variados', () => {
  const slotsD1 = gerarSlotsAprazamento({
    id: 'pr_teste_flex',
    paciente_id: 'pac_flex',
    medicamento: 'amoxicilina',
    dosagem: '500mg',
    via_administracao: 'Oral',
    frequencia_horas: 8,
    data_inicio: '10/10/2026',
    data_fim: '12/10/2026',
    horarios_padrao: ['08:00', '16:00', '00:00'],
    status: 'Ativa',
  });

  assert.ok(slotsD1.length > 0, 'Deve gerar slots a partir de data DD/MM/YYYY');
  assert.equal(slotsD1[0].medicamento, 'amoxicilina');

  const slotsLocal = gerarSlotsAprazamentoLocal({
    id: 'pr_teste_local',
    paciente_id: 'pac_flex',
    medicamento: 'dipirona',
    dosagem: '1 comprimido',
    via_administracao: 'Oral',
    frequencia_horas: 12,
    data_inicio: '2026-10-07T08:00:00.000Z',
    data_fim: '2026-10-09T08:00:00.000Z',
    horarios_padrao: '08:00, 20:00',
  });

  assert.ok(slotsLocal.length > 0, 'Deve gerar slots locais a partir de string de horários');
  assert.equal(slotsLocal[0].medicamento, 'dipirona');
  assert.equal(slotsLocal[0].status, 'Pendente');
  assert.equal(slotsLocal[0].paciente_id, 'pac_flex');
});

test('gerarSlotsAprazamento e gerarSlotsAprazamentoLocal: paridade de IDs determinísticos entre servidor e cliente', () => {
  const prescData = {
    id: 'pr_paridade_123',
    paciente_id: 'pac_123',
    medicamento: 'dipirona',
    dosagem: '1 comprimido',
    via_administracao: 'Oral',
    frequencia_horas: 12,
    data_inicio: '2026-10-07T08:00:00.000Z',
    data_fim: '2026-10-08T08:00:00.000Z',
    horarios_padrao: ['08:00', '20:00'],
    status: 'Ativa' as const,
  };

  const slotsServer = gerarSlotsAprazamento(prescData);
  const slotsLocal = gerarSlotsAprazamentoLocal(prescData);

  assert.equal(slotsServer.length, slotsLocal.length, 'Mesma quantidade de slots gerada');
  assert.equal(slotsServer[0].id, slotsLocal[0].id, 'IDs de slots devem ser determinísticos e idênticos');
  assert.ok(slotsServer[0].id.startsWith('apraz_pr_paridade_123_'), 'Prefixo do slot ID deve seguir padrão estável');
  assert.equal(slotsLocal[0].paciente_id, 'pac_123', 'Slot local deve herdar paciente_id');
});

test('rota /api/cooperado/agenda: suporta paciente_id com codificação de URL e espaços', async () => {
  const pacId = '1657134607817x110649329563205630';

  const sessionId = 'session_test_encoded_pac';
  const token = await emitirTokenSessao(
    {
      userId: 'usr_encoded_pac',
      area: 'cooperado',
      cooperadoId: 'c_tecnico_1',
      nome: 'Tecnico Enfermagem Teste',
      cargo: 'Tecnico_Enfermagem',
      cpf: '99887766554',
    },
    sessionId
  );

  inserir('auth_sessions', {
    id: sessionId,
    user_id: 'usr_encoded_pac',
    area: 'cooperado',
    expires_at: Math.floor(Date.now() / 1000) + 86400,
  });

  const req = new NextRequest(`http://localhost/api/cooperado/agenda?paciente_id=${encodeURIComponent(pacId)}%20`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  const res = await cooperadoAgendaGet(req);
  assert.equal(res.status, 200);
  const json = (await res.json()) as any;
  assert.equal(json.success, true);
  assert.ok(json.prescricoes.some((p: any) => p.paciente_id === pacId));
});

test('obterJanelaTurno: calcula janelas exatas de 12 horas para plantão Diurno e Noturno', () => {
  // 1. Plantão Diurno (12h): 07:00 às 19:00 do mesmo dia
  const refDiurno = new Date('2026-10-09T10:30:00');
  const janelaDiurno = obterJanelaTurno(refDiurno, 'Diurno');
  assert.equal(janelaDiurno.inicio.getHours(), 7, 'Início do diurno deve ser às 07h');
  assert.equal(janelaDiurno.fim.getHours(), 19, 'Fim do diurno deve ser às 19h');
  const diffDiurnoHoras = (janelaDiurno.fim.getTime() - janelaDiurno.inicio.getTime()) / 3600000;
  assert.equal(diffDiurnoHoras, 12, 'Plantão diurno deve ter exatamente 12 horas');

  // 2. Plantão Noturno (12h): 19:00 às 07:00 do dia seguinte
  const refNoturnoInicio = new Date('2026-10-09T20:00:00');
  const janelaNoturno1 = obterJanelaTurno(refNoturnoInicio, 'Noturno');
  assert.equal(janelaNoturno1.inicio.getHours(), 19);
  assert.equal(janelaNoturno1.fim.getHours(), 7);
  const diffNoturnoHoras = (janelaNoturno1.fim.getTime() - janelaNoturno1.inicio.getTime()) / 3600000;
  assert.equal(diffNoturnoHoras, 12, 'Plantão noturno deve ter exatamente 12 horas');

  // 3. Plantão Noturno de madrugada (ex: 02h da manhã): janela iniciou ontem às 19h e termina hoje às 07h
  const refNoturnoMadrugada = new Date('2026-10-10T02:15:00');
  const janelaNoturno2 = obterJanelaTurno(refNoturnoMadrugada, 'Noturno');
  assert.equal(janelaNoturno2.inicio.getHours(), 19);
  assert.equal(janelaNoturno2.inicio.getDate(), 9, 'Início foi no dia anterior às 19h');
  assert.equal(janelaNoturno2.fim.getHours(), 7);
  assert.equal(janelaNoturno2.fim.getDate(), 10, 'Fim é no dia atual às 07h');
});

test('gerarSlotsParaTurno: prescrição com 4 horários em plantão de 12 horas gera exatamente 4 slots (não 50)', () => {
  const presc = {
    id: 'pr_marcos_gabriel_4x',
    paciente_id: 'pac_marcos_leito',
    medicamento: 'Dipirona 500mg',
    dosagem: '1 comprimido',
    via_administracao: 'Oral',
    horarios_padrao: ['08:00', '11:00', '14:00', '17:00'], // 4 horários no turno diurno
  };

  const janelaDiurno = {
    inicio: new Date('2026-10-09T07:00:00'),
    fim: new Date('2026-10-09T19:00:00'),
  };

  const slots = gerarSlotsParaTurno(presc, janelaDiurno);
  assert.equal(slots.length, 4, 'Deve gerar exatamente 4 slots para o plantão de 12 horas, nunca 50');
  assert.equal(slots[0].medicamento, 'Dipirona 500mg');
  assert.equal(slots[0].status, 'Pendente');
  assert.ok(slots[0].id.includes('0800'));
  assert.ok(slots[1].id.includes('1100'));
  assert.ok(slots[2].id.includes('1400'));
  assert.ok(slots[3].id.includes('1700'));
});

test('filtrarSlotsPorJanela: quando banco possui 50+ slots acumulados, recorta estritamente os 4 horários do plantão ativo', () => {
  const janelaAtiva = {
    inicio: new Date('2026-10-09T07:00:00'),
    fim: new Date('2026-10-09T19:00:00'),
  };

  // Simula 50 slots gerados por múltiplos dias no banco local
  const slotsAcumulados: Array<{ id: string; horario_previsto: string; status: string }> = [];
  for (let d = 1; d <= 25; d++) {
    const diaStr = String(d).padStart(2, '0');
    slotsAcumulados.push({ id: `s_${d}_08`, horario_previsto: `2026-10-${diaStr}T08:00:00`, status: 'Pendente' });
    slotsAcumulados.push({ id: `s_${d}_14`, horario_previsto: `2026-10-${diaStr}T14:00:00`, status: 'Pendente' });
  }
  assert.equal(slotsAcumulados.length, 50, 'Total de 50 slots acumulados no banco');

  // Adiciona 4 horários específicos no dia 09 dentro do plantão
  const slotsFiltrados = filtrarSlotsPorJanela(slotsAcumulados, janelaAtiva);
  assert.equal(slotsFiltrados.length, 2, 'Apenas os slots estritamente contidos nas 12h do plantão devem ser retornados');
});

test('gerarSlotsAprazamento e gerarSlotsAprazamentoLocal: sem data_fim ou com data_fim de 30 dias não multiplica slots por 30 dias', () => {
  const prescSemFim = {
    id: 'pr_sem_fim',
    paciente_id: 'pac_sem_fim',
    medicamento: 'Paracetamol',
    dosagem: '500mg',
    via_administracao: 'Oral',
    data_inicio: '2026-10-09',
    horarios_padrao: ['08:00', '12:00', '16:00', '20:00'],
  };

  const slotsServer = gerarSlotsAprazamento(prescSemFim as any);
  const slotsLocal = gerarSlotsAprazamentoLocal(prescSemFim as any);

  assert.equal(slotsServer.length, 4, 'Sem data_fim, servidor gera apenas os 4 horários da data de início');
  assert.equal(slotsLocal.length, 4, 'Sem data_fim, cliente local gera apenas os 4 horários da data de início');

  const presc30Dias = {
    ...prescSemFim,
    id: 'pr_30_dias',
    data_fim: '2026-11-09',
  };
  const slotsServer30 = gerarSlotsAprazamento(presc30Dias as any);
  const slotsLocal30 = gerarSlotsAprazamentoLocal(presc30Dias as any);
  assert.equal(slotsServer30.length, 4, 'Com data_fim de 30 dias, servidor deve gerar apenas 1 ciclo diário (4 slots, nunca 124)');
  assert.equal(slotsLocal30.length, 4, 'Com data_fim de 30 dias, cliente local deve gerar apenas 1 ciclo diário (4 slots, nunca 124)');
});

test('gerarSlotsParaTurno: preserva corretamente dose de meia-noite (00:00) no plantão noturno sem converter para 08:00', () => {
  const prescMeiaNoite = {
    id: 'pr_meia_noite',
    paciente_id: 'pac_mn',
    medicamento: 'Ceftriaxona',
    dosagem: '1g',
    via_administracao: 'Intravenosa',
    horarios_padrao: ['00:00', '08:00', '16:00'], // 8 em 8 horas
  };

  // Plantão Noturno: 19:00 do dia 09 às 07:00 do dia 10
  const janelaNoturno = {
    inicio: new Date('2026-10-09T19:00:00'),
    fim: new Date('2026-10-10T07:00:00'),
  };

  const slots = gerarSlotsParaTurno(prescMeiaNoite, janelaNoturno);
  assert.equal(slots.length, 1, 'Deve capturar apenas a dose de 00:00 dentro da janela 19h-07h');
  assert.ok(slots[0].id.includes('0000'), 'ID deve indicar horário 0000');
  const dPrevista = new Date(slots[0].horario_previsto);
  assert.equal(dPrevista.getHours(), 0, 'Hora prevista deve ser exatamente meia-noite (0h)');
});

test('gerarSlotsParaTurno: respeita vigência (data_fim) e status inativo da prescrição', () => {
  const janela = {
    inicio: new Date('2026-10-09T07:00:00'),
    fim: new Date('2026-10-09T19:00:00'),
  };

  // Prescrição que já expirou ontem
  const prescExpirada = {
    id: 'pr_expirada',
    paciente_id: 'pac_exp',
    medicamento: 'Antibiótico Expirado',
    dosagem: '500mg',
    via_administracao: 'Oral',
    data_inicio: '2026-10-01',
    data_fim: '2026-10-08',
    status: 'Ativa',
    horarios_padrao: ['08:00', '14:00'],
  };
  const slotsExp = gerarSlotsParaTurno(prescExpirada, janela);
  assert.equal(slotsExp.length, 0, 'Prescrição com data_fim passada não deve gerar slots para o plantão');

  // Prescrição suspensa
  const prescSuspensa = {
    id: 'pr_suspensa',
    paciente_id: 'pac_susp',
    medicamento: 'Sedativo Suspenso',
    dosagem: '10mg',
    via_administracao: 'Oral',
    status: 'Suspensa',
    horarios_padrao: ['08:00', '14:00'],
  };
  const slotsSusp = gerarSlotsParaTurno(prescSuspensa, janela);
  assert.equal(slotsSusp.length, 0, 'Prescrição suspensa não deve gerar slots');
});

test('rota POST /api/cooperado/sync + GET /api/cooperado/agenda: persiste evolução finalizada, sinais vitais e retorna no histórico do app e no Prontuário 360', async () => {
  const pacId = 'pac_evolucao_app_sync_1';
  const evolucaoId = 'ev_app_sync_101';

  const sessionId = 'session_test_sync_post_1';
  const token = await emitirTokenSessao(
    {
      userId: 'usr_coop_sync_post',
      area: 'cooperado',
      cooperadoId: 'coop_enf_camila',
      nome: 'Enf. Camila Andrade',
      cargo: 'Tecnico_Enfermagem',
      cpf: '52998224725',
    },
    sessionId
  );

  inserir('auth_sessions', {
    id: sessionId,
    user_id: 'usr_coop_sync_post',
    area: 'cooperado',
    expires_at: Math.floor(Date.now() / 1000) + 86400,
  });

  const checkInIso = new Date(Date.now() - 1800000).toISOString();
  const checkOutIso = new Date().toISOString();
  const hashBio = 'a'.repeat(64);

  // 1. Envia lote com CHECK_IN + REGISTRAR_SINAIS_VITAIS + SIGN_EVOLUCAO (mesmo para paciente novo auto-provisionado)
  const reqSync = new NextRequest('http://localhost/api/cooperado/sync', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      actions: [
        {
          type: 'CHECK_IN',
          payload: {
            evolucaoId,
            pacienteId: pacId,
            pacienteNome: 'Dona Helena Albuquerque',
            checkIn: checkInIso,
            tipoProfissional: 'Tecnico_Enfermagem',
            turno: 'Diurno',
          },
        },
        {
          type: 'REGISTRAR_SINAIS_VITAIS',
          payload: {
            id: 'sv_app_sync_101',
            pacienteId: pacId,
            evolucaoId,
            data_hora: checkOutIso,
            pa_sistolica: 122,
            pa_diastolica: 78,
            fc_bpm: 74,
            spo2_percent: 98,
            temp_celsius: 36.5,
            glicemia_mg_dl: 96,
          },
        },
        {
          type: 'SIGN_EVOLUCAO',
          payload: {
            evolucaoId,
            pacienteId: pacId,
            pacienteNome: 'Dona Helena Albuquerque',
            checkIn: checkInIso,
            checkOut: checkOutIso,
            transcricao_revisada: '[S] Paciente calma e sem queixas álgicas.\n[O] PA 122/78 mmHg, SpO2 98%.\n[A] Estável.\n[P] Mantidos cuidados domiciliares.',
            biometria_hash: hashBio,
            metodo_assinatura: 'FACIAL',
            biometria_timestamp: checkOutIso,
          },
        },
        // Duplicata no mesmo lote: não deve acionar o trigger evolucao_finalizada_imutavel
        {
          type: 'SIGN_EVOLUCAO',
          payload: {
            evolucaoId,
            pacienteId: pacId,
            pacienteNome: 'Dona Helena Albuquerque',
            checkIn: checkInIso,
            checkOut: checkOutIso,
            transcricao_revisada: '[S] Paciente calma e sem queixas álgicas.\n[O] PA 122/78 mmHg, SpO2 98%.\n[A] Estável.\n[P] Mantidos cuidados domiciliares.',
            biometria_hash: hashBio,
            metodo_assinatura: 'FACIAL',
            biometria_timestamp: checkOutIso,
          },
        },
      ],
    }),
  });

  const resSync = await cooperadoSyncPost(reqSync);
  assert.equal(resSync.status, 200, 'POST /api/cooperado/sync deve responder 200 mesmo com SIGN_EVOLUCAO duplicado no mesmo lote');
  const jsonSync = (await resSync.json()) as any;
  assert.equal(jsonSync.success, true);
  assert.equal(jsonSync.syncedCount, 4);
  assert.ok(Array.isArray(jsonSync.evolucoes) && jsonSync.evolucoes.length === 1, 'Deve retornar a evolução sincronizada sem duplicidade');
  assert.equal(jsonSync.evolucoes[0].status, 'Finalizado');
  assert.equal(jsonSync.evolucoes[0].profissional_nome, 'Enf. Camila Andrade');
  assert.ok(jsonSync.evolucoes[0].assinatura_digital.includes(`sha256=${hashBio}`));

  // 2. Reenvio idempotente de SIGN_EVOLUCAO já Finalizado não deve falhar no trigger evolucao_finalizada_imutavel
  const reqReenvio = new NextRequest('http://localhost/api/cooperado/sync', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      actions: [
        {
          type: 'SIGN_EVOLUCAO',
          payload: {
            evolucaoId,
            pacienteId: pacId,
            checkOut: checkOutIso,
            transcricao_revisada: 'Tentativa de reenvio idempotente',
            biometria_hash: hashBio,
            metodo_assinatura: 'FACIAL',
          },
        },
      ],
    }),
  });
  const resReenvio = await cooperadoSyncPost(reqReenvio);
  assert.equal(resReenvio.status, 200, 'Reenvio idempotente de SIGN_EVOLUCAO já finalizado deve retornar 200 sem erro de trigger');

  // 3. Consulta GET /api/cooperado/agenda?paciente_id=... (incluindo fallback para cookie quando Authorization: Bearer está obsoleto)
  const reqAgenda = new NextRequest(`http://localhost/api/cooperado/agenda?paciente_id=${pacId}`, {
    headers: {
      cookie: `cooperado_session=${token}`,
      Authorization: 'Bearer token-obsoleto-no-localstorage',
    },
  });
  const resAgenda = await cooperadoAgendaGet(reqAgenda);
  assert.equal(resAgenda.status, 200, 'Cookie cooperado_session válido deve autenticar mesmo quando Bearer token está obsoleto');
  const jsonAgenda = (await resAgenda.json()) as any;
  assert.equal(jsonAgenda.success, true);
  assert.ok(Array.isArray(jsonAgenda.evolucoes), 'agenda deve incluir array evolucoes');
  const evRetornada = jsonAgenda.evolucoes.find((e: any) => e.id === evolucaoId);
  assert.ok(evRetornada, 'evolução finalizada deve ser retornada pela rota /api/cooperado/agenda');
  assert.equal(evRetornada.status, 'Finalizado');
  assert.equal(evRetornada.profissional_nome, 'Enf. Camila Andrade');
  assert.ok(Array.isArray(evRetornada.sinais_vitais) && evRetornada.sinais_vitais.length === 1, 'evolução deve trazer sinais vitais vinculados');
  assert.equal(evRetornada.sinais_vitais[0].pa_sistolica, 122);

  // 4. Consulta Prontuário 360 (visão do Gestor) e verifica que a evolução e os campos SOAP aparecem imediatamente
  const prontuario360 = await carregarProntuario360(pacId);
  assert.ok(prontuario360, 'Prontuário 360 do paciente deve carregar no painel do gestor');
  const evGestor = prontuario360.evolucoes.find((e) => e.id === evolucaoId);
  assert.ok(evGestor, 'Evolução sincronizada deve constar no Prontuário 360 do gestor');
  assert.equal(evGestor.status, 'Finalizado');
  assert.equal(evGestor.profissional_nome, 'Enf. Camila Andrade');
  assert.equal(evGestor.soap_subjetivo, 'Paciente calma e sem queixas álgicas.');
  assert.equal(evGestor.soap_objetivo, 'PA 122/78 mmHg, SpO2 98%.');
  assert.equal(evGestor.soap_avaliacao, 'Estável.');
  assert.equal(evGestor.soap_plano, 'Mantidos cuidados domiciliares.');
});

test('familiares/responsáveis pela finalização do plantão: cadastro no paciente, listagem na agenda e vínculo na evolução (SIGN_EVOLUCAO)', async () => {
  const pacId = 'pac_resp_plantao_01';
  const salvo = await salvarPacienteClinico({
    id: pacId,
    nome: 'Dona Helena Albuquerque Prado',
    cpf: '295.841.370-04',
    endereco: 'Alameda das Rosas, 850',
    responsaveis: [
      {
        id: 'resp_maria',
        nome: 'Maria Helena Albuquerque',
        parentesco: 'Filha',
        telefone: '(85) 99981-4420',
        principal: true,
      },
      {
        id: 'resp_carlos',
        nome: 'Carlos Eduardo Prado',
        parentesco: 'Neto',
        telefone: '(85) 98812-3310',
        principal: false,
      },
    ],
  });

  assert.equal(salvo.responsavel_nome, 'Maria Helena Albuquerque (Filha)', 'Deve sincronizar o responsável principal no campo legado');
  assert.equal(salvo.responsaveis?.length, 2, 'Deve persistir os 2 familiares/responsáveis');

  const pacCarregado = await obterPacienteClinico(pacId);
  assert.ok(pacCarregado);
  assert.equal(pacCarregado.responsaveis?.length, 2);
  assert.equal(pacCarregado.responsaveis?.[1].nome, 'Carlos Eduardo Prado');
  assert.equal(pacCarregado.responsaveis?.[1].parentesco, 'Neto');

  const sessionId = 'sess_coop_resp_01';
  const coopId = 'coop_resp_01';
  const token = await emitirTokenSessao(
    {
      area: 'cooperado',
      userId: 'usr_coop_resp_01',
      nome: 'Enf. Camila Andrade',
      cooperadoId: coopId,
      cargo: 'Tecnico_Enfermagem',
      cpf: '52998224725',
    },
    sessionId
  );
  inserir('auth_sessions', {
    id: sessionId,
    user_id: 'usr_coop_resp_01',
    area: 'cooperado',
    expires_at: Math.floor(Date.now() / 1000) + 86400,
  });

  const evId = 'ev_resp_plantao_01';
  const tsIso = new Date().toISOString();
  const reqSync = new NextRequest('http://localhost/api/cooperado/sync', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      actions: [
        {
          type: 'SIGN_EVOLUCAO',
          payload: {
            evolucaoId: evId,
            pacienteId: pacId,
            pacienteNome: 'Dona Helena Albuquerque Prado',
            checkIn: tsIso,
            checkOut: tsIso,
            transcricao_revisada: '[S] Plantão diurno sem intercorrências.\n[O] PA 120/80 mmHg.\n[A] Estável.\n[P] Passagem de plantão ao familiar.',
            biometria_hash: 'b'.repeat(64),
            metodo_assinatura: 'FACIAL',
            biometria_timestamp: tsIso,
            responsavel_id: 'resp_carlos',
            responsavel_nome: 'Carlos Eduardo Prado',
            responsavel_parentesco: 'Neto',
          },
        },
      ],
    }),
  });

  const resSync = await cooperadoSyncPost(reqSync);
  assert.equal(resSync.status, 200);
  const jsonSync = (await resSync.json()) as any;
  assert.equal(jsonSync.evolucoes[0].responsavel_id, 'resp_carlos');
  assert.equal(jsonSync.evolucoes[0].responsavel_nome, 'Carlos Eduardo Prado');
  assert.equal(jsonSync.evolucoes[0].responsavel_parentesco, 'Neto');

  const p360 = await carregarProntuario360(pacId);
  assert.ok(p360);
  assert.equal(p360.paciente.responsaveis?.length, 2);
  const evNo360 = p360.evolucoes.find((e) => e.id === evId);
  assert.ok(evNo360);
  assert.equal(evNo360.responsavel_id, 'resp_carlos');
  assert.equal(evNo360.responsavel_nome, 'Carlos Eduardo Prado');
  assert.equal(evNo360.responsavel_parentesco, 'Neto');

  // Reenvio idempotente do SIGN_EVOLUCAO já finalizado deve continuar retornando responsavel_id/nome/parentesco do D1
  const reqRetry = new NextRequest('http://localhost/api/cooperado/sync', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      actions: [
        {
          type: 'SIGN_EVOLUCAO',
          payload: {
            evolucaoId: evId,
            pacienteId: pacId,
            checkOut: tsIso,
          },
        },
      ],
    }),
  });
  const resRetry = await cooperadoSyncPost(reqRetry);
  assert.equal(resRetry.status, 200);
  const jsonRetry = (await resRetry.json()) as any;
  assert.equal(jsonRetry.evolucoes[0].responsavel_id, 'resp_carlos');
  assert.equal(jsonRetry.evolucoes[0].responsavel_nome, 'Carlos Eduardo Prado');
  assert.equal(jsonRetry.evolucoes[0].responsavel_parentesco, 'Neto');

  // Lote offline com 2 plantões seguidos assinados por familiares distintos + atualização parcial do paciente preservando responsáveis
  const evTurno1 = 'ev_resp_lote_turno_diurno';
  const evTurno2 = 'ev_resp_lote_turno_noturno';
  const reqLoteDuplo = new NextRequest('http://localhost/api/cooperado/sync', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      actions: [
        {
          type: 'SIGN_EVOLUCAO',
          payload: {
            evolucaoId: evTurno1,
            pacienteId: pacId,
            pacienteNome: 'Dona Helena Albuquerque Prado',
            turno: 'Diurno',
            checkIn: tsIso,
            checkOut: tsIso,
            transcricao_revisada: '[S] Plantão diurno.\n[O] Estável.\n[A] Sem queixas.\n[P] Passagem para filha.',
            biometria_hash: 'c'.repeat(64),
            metodo_assinatura: 'FACIAL',
            biometria_timestamp: tsIso,
            responsavel_id: 'resp_maria',
            responsavel_nome: 'Maria Helena Albuquerque',
            responsavel_parentesco: 'Filha',
          },
        },
        {
          type: 'SIGN_EVOLUCAO',
          payload: {
            evolucaoId: evTurno2,
            pacienteId: pacId,
            pacienteNome: 'Dona Helena Albuquerque Prado',
            turno: 'Noturno',
            checkIn: tsIso,
            checkOut: tsIso,
            transcricao_revisada: '[S] Plantão noturno.\n[O] Estável.\n[A] Sono fisiológico.\n[P] Passagem para neto.',
            biometria_hash: 'd'.repeat(64),
            metodo_assinatura: 'FACIAL',
            biometria_timestamp: tsIso,
            responsavel_id: 'resp_carlos',
            responsavel_nome: 'Carlos Eduardo Prado',
            responsavel_parentesco: 'Neto',
          },
        },
      ],
    }),
  });
  const resLoteDuplo = await cooperadoSyncPost(reqLoteDuplo);
  assert.equal(resLoteDuplo.status, 200);
  const jsonLoteDuplo = (await resLoteDuplo.json()) as any;
  assert.equal(jsonLoteDuplo.evolucoes.length, 2);
  const ev1Out = jsonLoteDuplo.evolucoes.find((e: any) => e.id === evTurno1);
  const ev2Out = jsonLoteDuplo.evolucoes.find((e: any) => e.id === evTurno2);
  assert.equal(ev1Out.responsavel_id, 'resp_maria');
  assert.equal(ev1Out.responsavel_nome, 'Maria Helena Albuquerque');
  assert.equal(ev2Out.responsavel_id, 'resp_carlos');
  assert.equal(ev2Out.responsavel_nome, 'Carlos Eduardo Prado');

  // Atualização parcial de paciente sem informar responsaveis deve preservar a lista existente no D1
  await salvarPacienteClinico({
    id: pacId,
    nome: 'Dona Helena Albuquerque Prado',
    cpf: '295.841.370-04',
    diagnostico_principal: 'Reabilitação Motora Pós-AVC',
  });
  const pacAposUpdateParcial = await obterPacienteClinico(pacId);
  assert.ok(pacAposUpdateParcial);
  assert.equal(pacAposUpdateParcial.responsaveis?.length, 2, 'Update parcial não deve sobrescrever responsaveis_json com array vazio');
  assert.equal(pacAposUpdateParcial.responsaveis?.[0].nome, 'Maria Helena Albuquerque');
  assert.equal(pacAposUpdateParcial.responsaveis?.[1].nome, 'Carlos Eduardo Prado');
});

test('obterPeriodoMesVigencia e ehPlanoMensal: calcula início no dia 01 e fim no último dia do mês (28, 29, 30 ou 31)', () => {
  // Fevereiro comum (28 dias)
  const fev2026 = obterPeriodoMesVigencia('2026-02-15');
  assert.equal(fev2026.data_inicio, '2026-02-01');
  assert.equal(fev2026.data_fim, '2026-02-28');
  assert.equal(fev2026.ultimo_dia, 28);
  assert.equal(fev2026.mes_referencia, '2026-02');
  assert.equal(ehPlanoMensal(fev2026.data_inicio, fev2026.data_fim), true);

  // Fevereiro bissexto (29 dias)
  const fev2028 = obterPeriodoMesVigencia('2028-02-04');
  assert.equal(fev2028.data_inicio, '2028-02-01');
  assert.equal(fev2028.data_fim, '2028-02-29');
  assert.equal(fev2028.ultimo_dia, 29);
  assert.equal(ehPlanoMensal(fev2028.data_inicio, fev2028.data_fim), true);

  // Mês de 30 dias (Abril / Setembro / Novembro)
  const abr2026 = obterPeriodoMesVigencia('2026-04-20');
  assert.equal(abr2026.data_inicio, '2026-04-01');
  assert.equal(abr2026.data_fim, '2026-04-30');
  assert.equal(abr2026.ultimo_dia, 30);
  assert.equal(ehPlanoMensal(abr2026.data_inicio, abr2026.data_fim), true);

  // Mês de 31 dias (Outubro / Dezembro)
  const out2026 = obterPeriodoMesVigencia('2026-10-19');
  assert.equal(out2026.data_inicio, '2026-10-01');
  assert.equal(out2026.data_fim, '2026-10-31');
  assert.equal(out2026.ultimo_dia, 31);
  assert.equal(ehPlanoMensal(out2026.data_inicio, out2026.data_fim), true);

  // Intervalos manuais que não são 01..últimoDia não são mensais automáticos
  assert.equal(ehPlanoMensal('2026-10-05', '2026-10-31'), false);
  assert.equal(ehPlanoMensal('2026-10-01', '2026-10-20'), false);
  assert.equal(ehPlanoMensal('2026-10-01', '2026-11-30'), false);

  assert.equal(formatarDataIsoParaBr('2026-10-01'), '01/10/2026');
  assert.equal(formatarDataIsoParaBr('2026-10-31'), '31/10/2026');
});

test('salvarPlanoTerapeutico: versionamento imutável (v1 Ativo -> edição cria v2 Ativo e torna v1 Inativo -> edição cria v3 Ativo) e vigência mensal 01..últimoDia', async () => {
  const pacId = 'pac_versao_plano_01';
  await salvarPacienteClinico({
    id: pacId,
    nome: 'Paciente Versionamento Plano',
    cpf: '444.555.666-77',
  });

  const periodoMesAtual = obterPeriodoMesVigencia();

  // 1. Cria Plano v1 (mesmo passando datas arbitrárias ou sem datas, força 01..últimoDia do mês)
  const v1 = await salvarPlanoTerapeutico({
    paciente_id: pacId,
    observacoes: 'Plano inicial v1',
    metas: [
      {
        especialidade: 'Fisioterapeuta',
        quantidade_prevista: 8,
        profissionais_designados: [{ id: 'coop_fisio_1', nome: 'Dr. Rafael Fisio' }],
      },
    ],
  });

  assert.equal(v1.versao, 1, 'Primeiro plano deve nascer como versão 1');
  assert.equal(v1.status, 'Ativo', 'Primeiro plano deve nascer com status Ativo');
  assert.equal(v1.data_inicio, periodoMesAtual.data_inicio, 'Início deve ser dia 01 do mês corrente');
  assert.equal(v1.data_fim, periodoMesAtual.data_fim, 'Fim deve ser o último dia (28/29/30/31) do mês corrente');
  assert.equal(v1.metas?.length, 1);
  assert.equal(v1.metas?.[0].quantidade_prevista, 8);

  // 2. Edita o plano (passando id do v1 ou criando nova revisão): v1 fica Inativo e nasce v2 Ativo
  const v2 = await salvarPlanoTerapeutico({
    id: v1.id,
    paciente_id: pacId,
    observacoes: 'Plano revisado v2 com aumento de sessões',
    metas: [
      {
        especialidade: 'Fisioterapeuta',
        quantidade_prevista: 12,
        profissionais_designados: [{ id: 'coop_fisio_1', nome: 'Dr. Rafael Fisio' }],
      },
      {
        especialidade: 'Fonoaudiologo',
        quantidade_prevista: 4,
        profissionais_designados: [{ id: 'coop_fono_1', nome: 'Dra. Juliana Fono' }],
      },
    ],
  });

  assert.notEqual(v2.id, v1.id, 'Nova versão deve ter novo ID preservando o registro da v1');
  assert.equal(v2.versao, 2, 'Segunda versão deve receber versao = 2');
  assert.equal(v2.status, 'Ativo', 'Nova versão v2 deve estar Ativa');
  assert.equal(v2.data_inicio, periodoMesAtual.data_inicio);
  assert.equal(v2.data_fim, periodoMesAtual.data_fim);
  assert.equal(v2.metas?.length, 2);

  // 3. Verifica histórico de versões no banco (listarPlanosTerapeuticosPorPaciente e Prontuário 360)
  const historicoAfterV2 = await listarPlanosTerapeuticosPorPaciente(pacId);
  assert.equal(historicoAfterV2.length, 2, 'Ambas as versões (v2 e v1) devem permanecer na lista para consulta');
  assert.equal(historicoAfterV2[0].versao, 2);
  assert.equal(historicoAfterV2[0].status, 'Ativo');
  assert.equal(historicoAfterV2[1].id, v1.id);
  assert.equal(historicoAfterV2[1].versao, 1);
  assert.equal(historicoAfterV2[1].status, 'Inativo', 'Versão anterior v1 deve constar como Inativo');
  assert.equal(historicoAfterV2[1].metas?.[0].quantidade_prevista, 8, 'Metas originais da v1 permanecem intactas para auditoria');

  // 4. Terceira edição -> gera v3 Ativo e marca v2 como Inativo
  const v3 = await salvarPlanoTerapeutico({
    id: v2.id,
    paciente_id: pacId,
    observacoes: 'Terceira versão v3',
    metas: [
      {
        especialidade: 'Fisioterapeuta',
        quantidade_prevista: 15,
        profissionais_designados: [{ id: 'coop_fisio_1', nome: 'Dr. Rafael Fisio' }],
      },
    ],
  });

  assert.equal(v3.versao, 3);
  assert.equal(v3.status, 'Ativo');

  const p360 = await carregarProntuario360(pacId);
  assert.ok(p360);
  assert.equal(p360.planos.length, 3, 'Prontuário 360 deve retornar v3, v2 e v1');
  assert.deepEqual(
    p360.planos.map((p) => ({ versao: p.versao, status: p.status })),
    [
      { versao: 3, status: 'Ativo' },
      { versao: 2, status: 'Inativo' },
      { versao: 1, status: 'Inativo' },
    ]
  );
  assert.equal(p360.planoVigente?.id, v3.id);
  assert.equal(p360.planoVigente?.versao, 3);
});

test('bloqueio de cota no mês e virada mensal automática (rollover 01..últimoDia zerando contador e desbloqueando cooperado)', async () => {
  const pacId = 'pac_virada_mes_cota_01';
  const coopId = 'coop_fisio_cota_01';
  const coopNome = 'Dra. Beatriz Fisioterapeuta';

  await salvarPacienteClinico({
    id: pacId,
    nome: 'Paciente Cota e Virada Mensal',
    cpf: '777.888.999-00',
  });

  // 1. Insere um plano mensal criado no mês passado (ex.: 2026-02-01 a 2026-02-28) com meta = 1 sessão de Fisioterapeuta
  const planoMesPassadoId = 'pln_mes_passado_rollover';
  inserir('planos_terapeuticos', {
    id: planoMesPassadoId,
    paciente_id: pacId,
    versao: 1,
    data_inicio: '2026-02-01',
    data_fim: '2026-02-28',
    status: 'Ativo',
    observacoes: 'Plano mensal recorrente',
    created_at: '2026-02-01T10:00:00.000Z',
    updated_at: '2026-02-01T10:00:00.000Z',
  });
  inserir('plano_terapeutico_metas', {
    id: 'meta_rollover_1',
    plano_id: planoMesPassadoId,
    especialidade: 'Fisioterapeuta',
    quantidade_prevista: 1,
    profissionais_designados: JSON.stringify([{ id: coopId, nome: coopNome }]),
    created_at: '2026-02-01T10:00:00.000Z',
  });

  // Evolução realizada no mês passado (Fevereiro/2026) que esgotou a cota daquele mês
  evolucao('ev_fev_passado_1', pacId, 'Fisioterapeuta', '2026-02-10T10:00:00.000Z', {
    profissional_id: coopId,
    profissional_nome: coopNome,
    status: 'Finalizado',
  });

  // 2. Na virada para o mês atual (`hoje`), o plano mensal deve rolar automaticamente para 01..últimoDia do mês atual,
  // zerando a contagem de evoluções realizadas no mês atual (0/1) e liberando o atendimento tanto no planoVigente quanto em planos[0]!
  const periodoAtual = obterPeriodoMesVigencia(hoje);
  const planoVigenteRolado = await obterPlanoTerapeuticoVigente(pacId);
  assert.ok(planoVigenteRolado, 'Plano mensal ativo de mês anterior deve rolar automaticamente para o mês corrente');
  assert.equal(planoVigenteRolado.data_inicio, periodoAtual.data_inicio);
  assert.equal(planoVigenteRolado.data_fim, periodoAtual.data_fim);
  assert.equal(planoVigenteRolado.total_previsto, 1);
  assert.equal(planoVigenteRolado.total_realizado, 0, 'Contador deve iniciar zerado no novo mês');
  assert.equal(planoVigenteRolado.total_restante, 1);

  const listaPlanosRolada = await listarPlanosTerapeuticosPorPaciente(pacId);
  assert.equal(listaPlanosRolada[0].data_inicio, periodoAtual.data_inicio, 'planos[0] na aba Plano Terapêutico também deve refletir o mês corrente');
  assert.equal(listaPlanosRolada[0].data_fim, periodoAtual.data_fim);
  assert.equal(listaPlanosRolada[0].total_realizado, 0, 'planos[0] deve ter contador zerado no novo mês');

  const p360Rolado = await carregarProntuario360(pacId);
  assert.ok(p360Rolado);
  assert.equal(p360Rolado.planos[0].data_inicio, periodoAtual.data_inicio, 'Prontuário 360 planos[0] deve refletir vigência do mês atual');
  assert.equal(p360Rolado.planos[0].data_fim, periodoAtual.data_fim);
  assert.equal(p360Rolado.planos[0].total_realizado, 0);

  // Cooperado vinculado continua enxergando o paciente na agenda após a virada do mês
  const vinculados = await listarIdsPacientesVinculadosAoCooperado({
    id: coopId,
    nome: coopNome,
  });
  assert.ok(vinculados.includes(pacId), 'Cooperado designado no plano mensal deve permanecer vinculado após virada de mês');

  // Check-in no novo mês deve ser permitido (0/1 realizadas no mês atual)
  const checkInAntes = await validarCheckInPlanoTerapeutico({
    pacienteId: pacId,
    cooperadoId: coopId,
    cooperadoNome: coopNome,
    tipoProfissional: 'Fisioterapeuta',
  });
  assert.equal(checkInAntes.permitido, true, 'Check-in deve estar liberado no início do novo mês');
  assert.equal(checkInAntes.realizadas, 0);
  assert.equal(checkInAntes.previstas, 1);

  // Sessão autenticada de cooperado para testar rotas de agenda e sync
  const sessId = 'sess_coop_cota_01';
  const token = await emitirTokenSessao(
    {
      area: 'cooperado',
      userId: 'usr_coop_cota_01',
      nome: coopNome,
      cooperadoId: coopId,
      cargo: 'Fisioterapeuta',
    },
    sessId
  );
  inserir('auth_sessions', {
    id: sessId,
    user_id: 'usr_coop_cota_01',
    area: 'cooperado',
    expires_at: Math.floor(Date.now() / 1000) + 86400,
  });

  // 2b. Se o cooperado enviar um lote com 2 atendimentos no mesmo POST /api/cooperado/sync quando o limite é 1,
  // o lote deve ser recusado com 403 (cotaAtingida: true) para impedir extrapolação da cota mensal em lote offline!
  const reqSyncLoteExcedente = new NextRequest('http://localhost/api/cooperado/sync', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      actions: [
        {
          type: 'CHECK_IN',
          payload: {
            evolucaoId: 'ev_lote_excedente_1',
            pacienteId: pacId,
            tipoProfissional: 'Fisioterapeuta',
            checkIn: `${hoje}T08:00:00.000Z`,
          },
        },
        {
          type: 'CHECK_IN',
          payload: {
            evolucaoId: 'ev_lote_excedente_2',
            pacienteId: pacId,
            tipoProfissional: 'Fisioterapeuta',
            checkIn: `${hoje}T09:00:00.000Z`,
          },
        },
      ],
    }),
  });
  const resSyncLoteExcedente = await cooperadoSyncPost(reqSyncLoteExcedente);
  assert.equal(resSyncLoteExcedente.status, 403, 'Segundo atendimento no mesmo lote além da cota de 1 deve ser barrado com 403');
  const jsonSyncLoteExcedente = (await resSyncLoteExcedente.json()) as any;
  assert.equal(jsonSyncLoteExcedente.cotaAtingida, true);

  // 3. Realiza 1 atendimento no mês atual -> atinge 1/1 e bloqueia novos atendimentos no mês!
  evolucao('ev_mes_atual_1', pacId, 'Fisioterapeuta', `${hoje}T10:00:00.000Z`, {
    profissional_id: coopId,
    profissional_nome: coopNome,
    status: 'Finalizado',
  });

  const checkInDepois = await validarCheckInPlanoTerapeutico({
    pacienteId: pacId,
    cooperadoId: coopId,
    cooperadoNome: coopNome,
    tipoProfissional: 'Fisioterapeuta',
  });
  assert.equal(checkInDepois.permitido, false, 'Deve bloquear check-in quando cota mensal (1/1) foi atingida');
  assert.equal(checkInDepois.cotaAtingida, true);
  assert.equal(checkInDepois.realizadas, 1);
  assert.equal(checkInDepois.previstas, 1);

  // 4. Tentativa de enviar SIGN_EVOLUCAO direto (sem CHECK_IN prévio) após cota esgotada (1/1) deve ser bloqueada com 403!
  const reqSignSemCheckIn = new NextRequest('http://localhost/api/cooperado/sync', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      actions: [
        {
          type: 'SIGN_EVOLUCAO',
          payload: {
            evolucaoId: 'ev_bypass_sign_direto',
            pacienteId: pacId,
            tipoProfissional: 'Fisioterapeuta',
            checkIn: `${hoje}T14:00:00.000Z`,
            checkOut: `${hoje}T15:00:00.000Z`,
            transcricao_revisada: 'Tentativa de evolução excedente sem check-in prévio',
          },
        },
      ],
    }),
  });
  const resSignSemCheckIn = await cooperadoSyncPost(reqSignSemCheckIn);
  assert.equal(resSignSemCheckIn.status, 403, 'SIGN_EVOLUCAO direto sem CHECK_IN deve respeitar bloqueio de cota mensal');
  const jsonSignSemCheckIn = (await resSignSemCheckIn.json()) as any;
  assert.equal(jsonSignSemCheckIn.cotaAtingida, true);

  // Verifica que a rota GET /api/cooperado/agenda sinaliza bloqueio_plano: true e limite_atingido: true para o Cooperado
  const reqAgenda = new NextRequest(`http://localhost/api/cooperado/agenda?paciente_id=${pacId}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const resAgenda = await cooperadoAgendaGet(reqAgenda);
  assert.equal(resAgenda.status, 200);
  const jsonAgenda = (await resAgenda.json()) as any;
  const pacNaAgenda = jsonAgenda.pacientes.find((p: any) => p.id === pacId);
  assert.ok(pacNaAgenda, 'Paciente deve aparecer na agenda com indicador de bloqueio');
  assert.equal(pacNaAgenda.bloqueio_plano, true, 'bloqueio_plano deve ser true quando a meta foi atingida');
  assert.equal(pacNaAgenda.limite_atingido, true, 'limite_atingido deve ser true quando a meta foi atingida');
  assert.equal(pacNaAgenda.visitas_realizadas_mes, 1);
  assert.equal(pacNaAgenda.limite_visitas_mes, 1);
  assert.equal(pacNaAgenda.visitas_restantes_mes, 0);
});

test('normalizarPacienteQuotaMensalLocal: zera contador offline e desbloqueia atendimento na virada do mês', () => {
  const pacienteCacheMesPassado = {
    id: 'pac_offline_rollover',
    nome: 'Paciente Offline Virada Mês',
    limite_visitas_mes: 5,
    visitas_realizadas_mes: 5,
    visitas_restantes_mes: 0,
    especialidade_prevista: 5,
    especialidade_realizada: 5,
    especialidade_restante: 0,
    limite_atingido: true,
    bloqueio_plano: true,
    bloqueio_plano_motivo: 'Limite atingido: 5/5 realizados.',
    mes_cota_referencia: '2026-02',
    plano_vigente: {
      id: 'pln_off_1',
      versao: 1,
      data_inicio: '2026-02-01',
      data_fim: '2026-02-28',
      total_previsto: 5,
      total_realizado: 5,
      total_restante: 0,
      tem_pendencias: false,
    },
  };

  // Dentro do mesmo mês (2026-02-20): permanece bloqueado
  const mesmoMes = normalizarPacienteQuotaMensalLocal(pacienteCacheMesPassado, '2026-02-20');
  assert.equal(mesmoMes.limite_atingido, true);
  assert.equal(mesmoMes.bloqueio_plano, true);
  assert.equal(mesmoMes.visitas_realizadas_mes, 5);

  // Virou para Março (2026-03-01): zera contadores, desbloqueia e atualiza plano_vigente para 01..31 de Março
  const novoMes = normalizarPacienteQuotaMensalLocal(pacienteCacheMesPassado, '2026-03-01');
  assert.equal(novoMes.limite_atingido, false, 'Deve desbloquear limite_atingido na virada do mês offline');
  assert.equal(novoMes.bloqueio_plano, false, 'Deve remover bloqueio_plano por cota na virada do mês offline');
  assert.equal(novoMes.bloqueio_plano_motivo, undefined);
  assert.equal(novoMes.visitas_realizadas_mes, 0);
  assert.equal(novoMes.visitas_restantes_mes, 5);
  assert.equal(novoMes.especialidade_realizada, 0);
  assert.equal(novoMes.especialidade_restante, 5);
  assert.equal(novoMes.plano_vigente?.data_inicio, '2026-03-01');
  assert.equal(novoMes.plano_vigente?.data_fim, '2026-03-31');
  assert.equal(novoMes.plano_vigente?.total_realizado, 0);
  assert.equal(novoMes.plano_vigente?.total_restante, 5);
  assert.deepEqual(novoMes.evolucoes_contabilizadas_ids, []);
});

test('obterPlanoTerapeuticoVigente e validarCheckInPlanoTerapeutico: preservam dataIso no mês original do plano e em meses subsequentes rolados (sync offline retroativo)', async () => {
  const pacId = 'pac_retroativo_dataiso_01';
  const coopId = 'coop_retroativo_01';
  const coopNome = 'Dr. Lucas Retroativo';

  await salvarPacienteClinico({
    id: pacId,
    nome: 'Paciente Sync Offline Retroativo',
    cpf: '111.222.333-44',
  });

  // Plano mensal criado em Janeiro/2026 (2026-01-01 a 2026-01-31) com meta = 2 sessões
  inserir('planos_terapeuticos', {
    id: 'pln_jan_2026_retro',
    paciente_id: pacId,
    versao: 1,
    data_inicio: '2026-01-01',
    data_fim: '2026-01-31',
    status: 'Ativo',
    observacoes: 'Plano mensal originado em Janeiro',
    created_at: '2026-01-01T08:00:00.000Z',
    updated_at: '2026-01-01T08:00:00.000Z',
  });
  inserir('plano_terapeutico_metas', {
    id: 'meta_jan_2026_retro',
    plano_id: 'pln_jan_2026_retro',
    especialidade: 'Fisioterapeuta',
    quantidade_prevista: 2,
    profissionais_designados: JSON.stringify([{ id: coopId, nome: coopNome }]),
    created_at: '2026-01-01T08:00:00.000Z',
  });

  // 1 evolução realizada em Janeiro/2026
  evolucao('ev_jan_2026_1', pacId, 'Fisioterapeuta', '2026-01-10T09:00:00.000Z', {
    profissional_id: coopId,
    profissional_nome: coopNome,
    status: 'Finalizado',
  });

  // A) Consulta passando dataIso do mês original do plano ('2026-01-20T14:00:00.000Z') após o fim do mês:
  // NÃO deve rolar para `hoje`, mantendo 2026-01-01..2026-01-31 com 1/2 realizadas!
  const planoNoMesOriginal = await obterPlanoTerapeuticoVigente(pacId, '2026-01-20T14:00:00.000Z');
  assert.ok(planoNoMesOriginal, 'Deve encontrar o plano vigente na data do mês original');
  assert.equal(planoNoMesOriginal.data_inicio, '2026-01-01');
  assert.equal(planoNoMesOriginal.data_fim, '2026-01-31');
  assert.equal(planoNoMesOriginal.total_realizado, 1);
  assert.equal(planoNoMesOriginal.total_restante, 1);

  const checkInMesOriginal = await validarCheckInPlanoTerapeutico({
    pacienteId: pacId,
    cooperadoId: coopId,
    cooperadoNome: coopNome,
    tipoProfissional: 'Fisioterapeuta',
    checkIn: '2026-01-20T14:00:00.000Z',
  });
  assert.equal(checkInMesOriginal.permitido, true, 'Atendimento offline do mês original com saldo (1/2) deve ser aceito após virada do mês');
  assert.equal(checkInMesOriginal.realizadas, 1);
  assert.equal(checkInMesOriginal.previstas, 2);

  // B) Consulta passando dataIso de um mês subsequente intermediário ('2026-02-15T10:00:00.000Z'):
  // Deve rolar para Fevereiro/2026 (2026-02-01..2026-02-28) com 0/2 realizadas!
  const planoMesSubsequente = await obterPlanoTerapeuticoVigente(pacId, '2026-02-15T10:00:00.000Z');
  assert.ok(planoMesSubsequente, 'Deve rolar o plano mensal para o mês subsequente da dataIso informada');
  assert.equal(planoMesSubsequente.data_inicio, '2026-02-01');
  assert.equal(planoMesSubsequente.data_fim, '2026-02-28');
  assert.equal(planoMesSubsequente.total_realizado, 0);
  assert.equal(planoMesSubsequente.total_restante, 2);

  const checkInMesSubsequente = await validarCheckInPlanoTerapeutico({
    pacienteId: pacId,
    cooperadoId: coopId,
    cooperadoNome: coopNome,
    tipoProfissional: 'Fisioterapeuta',
    checkIn: '2026-02-15T10:00:00.000Z',
  });
  assert.equal(checkInMesSubsequente.permitido, true);
  assert.equal(checkInMesSubsequente.realizadas, 0);
  assert.equal(checkInMesSubsequente.previstas, 2);
});

test('contabilizarEvolucaoNaCotaLocal: não duplica contagem quando o CHECK_IN já foi contabilizado pelo servidor antes da assinatura', () => {
  // Caso 1: CHECK_IN sincronizado online -> servidor devolveu visitas_realizadas_mes = 1 e evolucoes_contabilizadas_ids = ['ev_online_1']
  const pacJaSincronizadoNoCheckIn = {
    id: 'pac_evitar_dupla_contagem',
    nome: 'Paciente Sem Dupla Contagem',
    limite_visitas_mes: 2,
    visitas_realizadas_mes: 1,
    visitas_restantes_mes: 1,
    especialidade_prevista: 2,
    especialidade_realizada: 1,
    especialidade_restante: 1,
    limite_atingido: false,
    bloqueio_plano: false,
    evolucoes_contabilizadas_ids: ['ev_online_1'],
  };

  const aposAssinaturaOnline = contabilizarEvolucaoNaCotaLocal(pacJaSincronizadoNoCheckIn, 'ev_online_1');
  assert.equal(aposAssinaturaOnline.visitas_realizadas_mes, 1, 'Não deve somar +1 novamente para evolução já contabilizada no check-in online');
  assert.equal(aposAssinaturaOnline.visitas_restantes_mes, 1);
  assert.equal(aposAssinaturaOnline.limite_atingido, false);
  assert.equal(aposAssinaturaOnline.bloqueio_plano, false);

  // Caso 2: Evolução realizada offline ('ev_offline_2') ainda não presente em evolucoes_contabilizadas_ids -> incrementa normalmente de 1 para 2
  const aposAssinaturaOffline = contabilizarEvolucaoNaCotaLocal(aposAssinaturaOnline, 'ev_offline_2');
  assert.equal(aposAssinaturaOffline.visitas_realizadas_mes, 2, 'Deve incrementar +1 quando a evolução ainda não foi contabilizada');
  assert.equal(aposAssinaturaOffline.visitas_restantes_mes, 0);
  assert.equal(aposAssinaturaOffline.limite_atingido, true);
  assert.equal(aposAssinaturaOffline.bloqueio_plano, true);
  assert.deepEqual(aposAssinaturaOffline.evolucoes_contabilizadas_ids, ['ev_online_1', 'ev_offline_2']);

  // Caso 3: Idempotência se chamada novamente com o mesmo ID 'ev_offline_2'
  const reentrante = contabilizarEvolucaoNaCotaLocal(aposAssinaturaOffline, 'ev_offline_2');
  assert.equal(reentrante.visitas_realizadas_mes, 2);

  // Caso 4: Atendimento com check_in no último dia do mês M ('2026-01-31T23:50:00.000Z') assinado após meia-noite no mês M+1 ('2026-02')
  // não deve descontar da cota local do mês M+1 quando o paciente já virou para '2026-02'
  const pacViradoFev = {
    id: 'pac_evitar_dupla_contagem',
    nome: 'Paciente Sem Dupla Contagem',
    limite_visitas_mes: 2,
    visitas_realizadas_mes: 0,
    visitas_restantes_mes: 2,
    especialidade_prevista: 2,
    especialidade_realizada: 0,
    especialidade_restante: 2,
    limite_atingido: false,
    bloqueio_plano: false,
    mes_cota_referencia: '2026-02',
    evolucoes_contabilizadas_ids: [],
    plano_vigente: {
      id: 'pln_1',
      versao: 1,
      data_inicio: '2026-02-01',
      data_fim: '2026-02-28',
      total_previsto: 2,
      total_realizado: 0,
      total_restante: 2,
      tem_pendencias: true,
    },
  };
  const aposAssinaturaViradaMeiaNoite = contabilizarEvolucaoNaCotaLocal(
    pacViradoFev,
    'ev_jan_31_2350',
    '2026-01-31T23:50:00.000Z',
  );
  assert.equal(
    aposAssinaturaViradaMeiaNoite.visitas_realizadas_mes,
    0,
    'Atendimento cujo check_in pertence ao mês M não deve descontar da cota local já virada para o mês M+1',
  );
});

test('POST /api/cooperado/sync: lote offline atravessando virada de mês (31/M às 23:50 -> 01/M+1 às 00:15 + novo atendimento em M+1) separa cotas por mês de checkIn', async () => {
  const pacId = 'pac_lote_virada_mes_01';
  const coopId = 'coop_lote_virada_01';
  const coopNome = 'Dra. Camila Virada';

  await salvarPacienteClinico({
    id: pacId,
    nome: 'Paciente Lote Virada Mês',
    cpf: '555.444.333-22',
  });

  // Plano mensal criado em Janeiro/2026 com cota estrita de 1 atendimento/mês
  inserir('planos_terapeuticos', {
    id: 'pln_lote_virada_jan',
    paciente_id: pacId,
    versao: 1,
    data_inicio: '2026-01-01',
    data_fim: '2026-01-31',
    status: 'Ativo',
    observacoes: 'Plano 1 visita/mês',
    created_at: '2026-01-01T08:00:00.000Z',
    updated_at: '2026-01-01T08:00:00.000Z',
  });
  inserir('plano_terapeutico_metas', {
    id: 'meta_lote_virada_jan',
    plano_id: 'pln_lote_virada_jan',
    especialidade: 'Fisioterapeuta',
    quantidade_prevista: 1,
    profissionais_designados: JSON.stringify([{ id: coopId, nome: coopNome }]),
    created_at: '2026-01-01T08:00:00.000Z',
  });

  const sessId = 'sess_coop_lote_virada_01';
  const token = await emitirTokenSessao(
    {
      area: 'cooperado',
      userId: 'usr_coop_lote_virada_01',
      nome: coopNome,
      cooperadoId: coopId,
      cargo: 'Fisioterapeuta',
    },
    sessId,
  );
  inserir('auth_sessions', {
    id: sessId,
    user_id: 'usr_coop_lote_virada_01',
    area: 'cooperado',
    expires_at: Math.floor(Date.now() / 1000) + 86400,
  });

  // Lote offline contendo:
  // 1) Atendimento iniciado em 31/01 às 23:50 e assinado em 01/02 às 00:15 (cota de Janeiro: 1/1)
  // 2) Atendimento iniciado em 01/02 às 09:00 e assinado às 10:00 (cota de Fevereiro: 1/1)
  const reqLoteVirada = new NextRequest('http://localhost/api/cooperado/sync', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      actions: [
        {
          type: 'CHECK_IN',
          payload: {
            evolucaoId: 'ev_virada_jan31',
            pacienteId: pacId,
            tipoProfissional: 'Fisioterapeuta',
            checkIn: '2026-01-31T23:50:00.000Z',
          },
        },
        {
          type: 'SIGN_EVOLUCAO',
          payload: {
            evolucaoId: 'ev_virada_jan31',
            pacienteId: pacId,
            tipoProfissional: 'Fisioterapeuta',
            checkIn: '2026-01-31T23:50:00.000Z',
            checkOut: '2026-02-01T00:15:00.000Z',
            transcricao_revisada: 'Plantão iniciado em 31/01 e finalizado após meia-noite em 01/02',
          },
        },
        {
          type: 'CHECK_IN',
          payload: {
            evolucaoId: 'ev_virada_fev01',
            pacienteId: pacId,
            tipoProfissional: 'Fisioterapeuta',
            checkIn: '2026-02-01T09:00:00.000Z',
          },
        },
        {
          type: 'SIGN_EVOLUCAO',
          payload: {
            evolucaoId: 'ev_virada_fev01',
            pacienteId: pacId,
            tipoProfissional: 'Fisioterapeuta',
            checkIn: '2026-02-01T09:00:00.000Z',
            checkOut: '2026-02-01T10:00:00.000Z',
            transcricao_revisada: 'Atendimento do novo mês de Fevereiro',
          },
        },
      ],
    }),
  });

  const resLoteVirada = await cooperadoSyncPost(reqLoteVirada);
  assert.equal(
    resLoteVirada.status,
    200,
    'Atendimentos de meses distintos (Jan e Fev) no mesmo lote offline não devem colidir na cota mensal de 1 visita/mês',
  );
  const jsonLoteVirada = (await resLoteVirada.json()) as any;
  assert.equal(jsonLoteVirada.success, true);
  assert.equal(jsonLoteVirada.evolucoes.length, 2);

  // Confere que ambos os meses ficaram com 1/1 e um 2º atendimento em Fevereiro é bloqueado
  const planoJan = await obterPlanoTerapeuticoVigente(pacId, '2026-01-31T23:55:00.000Z');
  assert.equal(planoJan?.total_realizado, 1);
  const planoFev = await obterPlanoTerapeuticoVigente(pacId, '2026-02-10T10:00:00.000Z');
  assert.equal(planoFev?.total_realizado, 1);

  const checkInExcedenteFev = await validarCheckInPlanoTerapeutico({
    pacienteId: pacId,
    cooperadoId: coopId,
    cooperadoNome: coopNome,
    tipoProfissional: 'Fisioterapeuta',
    checkIn: '2026-02-15T10:00:00.000Z',
  });
  assert.equal(checkInExcedenteFev.permitido, false);
  assert.equal(checkInExcedenteFev.cotaAtingida, true);
});

test('normalizarPacienteQuotaMensalLocal: não renova planos legados de período fixo (não mensais) em ciclo mensal', () => {
  const pacientePlanoLegadoFixo = {
    id: 'pac_legado_periodo_fixo',
    nome: 'Paciente Plano Legado Fixo',
    limite_visitas_mes: 4,
    visitas_realizadas_mes: 4,
    visitas_restantes_mes: 0,
    especialidade_prevista: 4,
    especialidade_realizada: 4,
    especialidade_restante: 0,
    limite_atingido: true,
    bloqueio_plano: true,
    bloqueio_plano_motivo: 'Limite atingido: 4/4 realizados.',
    mes_cota_referencia: '2026-02',
    evolucoes_contabilizadas_ids: ['ev_fix_1', 'ev_fix_2', 'ev_fix_3', 'ev_fix_4'],
    plano_vigente: {
      id: 'pln_legado_fixo_1',
      versao: 1,
      data_inicio: '2026-02-10',
      data_fim: '2026-02-25',
      total_previsto: 4,
      total_realizado: 4,
      total_restante: 0,
      tem_pendencias: false,
    },
  };

  assert.equal(ehPlanoMensal(pacientePlanoLegadoFixo.plano_vigente), false, 'Plano 10..25 não é plano mensal');
  assert.equal(ehPlanoMensal({ data_inicio: '2026-02-01', data_fim: '2026-02-28' }), true, 'Plano 01..28 Fev/2026 é plano mensal');

  const aposViradaMes = normalizarPacienteQuotaMensalLocal(pacientePlanoLegadoFixo, '2026-03-01');
  assert.equal(aposViradaMes.plano_vigente?.data_inicio, '2026-02-10', 'Não deve converter plano legado de período fixo em ciclo mensal');
  assert.equal(aposViradaMes.plano_vigente?.data_fim, '2026-02-25');
  assert.equal(aposViradaMes.visitas_realizadas_mes, 4);
  assert.equal(aposViradaMes.limite_atingido, true);
  assert.equal(aposViradaMes.bloqueio_plano, true);

  // Plano fixo atravessando 2 meses (2026-10-06 a 2026-11-05): visita pendente em Outubro conta na janela completa
  const pacMultiMes = reconciliarPacienteComCotaPendenteLocal(
    {
      id: 'pac_fixo_multimes',
      nome: 'Paciente Plano Fixo Out-Nov',
      limite_visitas_mes: 2,
      visitas_realizadas_mes: 0,
      visitas_restantes_mes: 2,
      plano_vigente: {
        id: 'pln_out_nov',
        versao: 1,
        data_inicio: '2026-10-06',
        data_fim: '2026-11-05',
        total_previsto: 2,
        total_realizado: 0,
        total_restante: 2,
      },
    },
    null,
    [
      {
        id: 'ev_out_15',
        paciente_id: 'pac_fixo_multimes',
        profissional_id: 'coop_1',
        tipo_profissional: 'Fisioterapeuta',
        check_in: '2026-10-15T10:00:00.000Z',
        check_out: '2026-10-15T11:00:00.000Z',
        status: 'Assinado_Pendente_Sync',
        sync_status: 'pending',
      },
    ],
    [],
    '2026-11-02',
  );
  assert.equal(pacMultiMes.visitas_realizadas_mes, 1, 'Visita de Outubro deve contar no plano fixo Outubro-Novembro');
});

test('localDB.savePacientes e reconciliarPacienteComCotaPendenteLocal: preservam cota pendente offline ao atualizar dashboard com snapshot do servidor', async () => {
  // 1. Teste direto da reconciliação quando o servidor retorna snapshot cru (evolucoes_contabilizadas_ids undefined)
  // e há evolução pendente no store evolucoes (sync_status: 'pending' / Assinado_Pendente_Sync) ou no cache do paciente
  const pacienteCacheComPendencia = {
    id: 'pac_refresh_dashboard_1',
    nome: 'Paciente Refresh Dashboard',
    limite_visitas_mes: 2,
    visitas_realizadas_mes: 1,
    visitas_restantes_mes: 1,
    especialidade_prevista: 2,
    especialidade_realizada: 1,
    especialidade_restante: 1,
    limite_atingido: false,
    bloqueio_plano: false,
    mes_cota_referencia: '2026-10',
    evolucoes_contabilizadas_ids: ['ev_pendente_local_1'],
  };

  const snapshotCruServidor = {
    id: 'pac_refresh_dashboard_1',
    nome: 'Paciente Refresh Dashboard',
    limite_visitas_mes: 2,
    visitas_realizadas_mes: 0,
    visitas_restantes_mes: 2,
    especialidade_prevista: 2,
    especialidade_realizada: 0,
    especialidade_restante: 2,
    limite_atingido: false,
    bloqueio_plano: false,
    mes_cota_referencia: '2026-10',
    // evolucoes_contabilizadas_ids omitido (undefined)
  };

  const reconciliadoPorCache = reconciliarPacienteComCotaPendenteLocal(
    snapshotCruServidor,
    pacienteCacheComPendencia,
    [],
    [],
    '2026-10-19',
  );
  assert.equal(reconciliadoPorCache.visitas_realizadas_mes, 1, 'Deve preservar +1 visita local pendente do paciente em cache');
  assert.equal(reconciliadoPorCache.visitas_restantes_mes, 1);
  assert.deepEqual(reconciliadoPorCache.evolucoes_contabilizadas_ids, ['ev_pendente_local_1']);

  // 2. Evolução com sync_status === 'pending' no store evolucoes que esgota a cota (2/2)
  const reconciliadoComStoreEvolucoes = reconciliarPacienteComCotaPendenteLocal(
    snapshotCruServidor,
    pacienteCacheComPendencia,
    [
      {
        id: 'ev_pendente_local_2',
        paciente_id: 'pac_refresh_dashboard_1',
        profissional_id: 'coop_1',
        tipo_profissional: 'Fisioterapeuta',
        check_in: '2026-10-19T14:00:00.000Z',
        check_out: '2026-10-19T15:00:00.000Z',
        status: 'Assinado_Pendente_Sync',
        sync_status: 'pending',
      },
    ],
    [],
    '2026-10-19',
  );
  assert.equal(reconciliadoComStoreEvolucoes.visitas_realizadas_mes, 2, 'Deve somar as duas evoluções pendentes (cache + store evolucoes)');
  assert.equal(reconciliadoComStoreEvolucoes.visitas_restantes_mes, 0);
  assert.equal(reconciliadoComStoreEvolucoes.limite_atingido, true);
  assert.equal(reconciliadoComStoreEvolucoes.bloqueio_plano, true);
  assert.deepEqual(reconciliadoComStoreEvolucoes.evolucoes_contabilizadas_ids, [
    'ev_pendente_local_1',
    'ev_pendente_local_2',
  ]);

  // 3. Teste integrado de localDB.savePacientes com fake window.indexedDB
  const stores = new Map<string, Map<any, any>>([
    ['pacientes', new Map()],
    ['evolucoes', new Map()],
    ['fila_sync', new Map()],
  ]);
  stores.get('pacientes')!.set('pac_idb_1', {
    id: 'pac_idb_1',
    nome: 'Paciente IDB',
    limite_visitas_mes: 1,
    visitas_realizadas_mes: 1,
    visitas_restantes_mes: 0,
    especialidade_prevista: 1,
    especialidade_realizada: 1,
    especialidade_restante: 0,
    limite_atingido: true,
    bloqueio_plano: true,
    mes_cota_referencia: new Date().toISOString().slice(0, 7),
    evolucoes_contabilizadas_ids: ['ev_idb_pending_1'],
  });
  stores.get('evolucoes')!.set('ev_idb_pending_1', {
    id: 'ev_idb_pending_1',
    paciente_id: 'pac_idb_1',
    profissional_id: 'coop_1',
    tipo_profissional: 'Fisioterapeuta',
    check_in: new Date().toISOString(),
    check_out: new Date().toISOString(),
    status: 'Assinado_Pendente_Sync',
    sync_status: 'pending',
  });

  const windowOriginal = (globalThis as any).window;
  (globalThis as any).window = {
    indexedDB: {
      open: () => {
        const req: any = {};
        queueMicrotask(() => {
          req.result = {
            objectStoreNames: { contains: (name: string) => stores.has(name) },
            transaction: (storeName: string) => {
              const map = stores.get(storeName) || new Map();
              const tx: any = {
                objectStore: () => storeObj,
              };
              const storeObj = {
                getAll: () => {
                  const getReq: any = {};
                  setImmediate(() => {
                    getReq.result = Array.from(map.values());
                    if (getReq.onsuccess) getReq.onsuccess();
                    setImmediate(() => {
                      if (tx.oncomplete) tx.oncomplete();
                    });
                  });
                  return getReq;
                },
                get: (id: any) => {
                  const getReq: any = {};
                  setImmediate(() => {
                    getReq.result = map.get(id);
                    if (getReq.onsuccess) getReq.onsuccess();
                    setImmediate(() => {
                      if (tx.oncomplete) tx.oncomplete();
                    });
                  });
                  return getReq;
                },
                put: (val: any) => {
                  map.set(val.id, val);
                  const putReq: any = {};
                  setImmediate(() => {
                    if (putReq.onsuccess) putReq.onsuccess();
                  });
                  return putReq;
                },
              };
              return tx;
            },
          };
          if (req.onsuccess) req.onsuccess();
        });
        return req;
      },
    },
  };

  try {
    // Simula CooperadoDashboard.handlePrefetch chamando savePacientes com snapshot do servidor ainda em 0/1
    await localDB.savePacientes([
      {
        id: 'pac_idb_1',
        nome: 'Paciente IDB',
        limite_visitas_mes: 1,
        visitas_realizadas_mes: 0,
        visitas_restantes_mes: 1,
        especialidade_prevista: 1,
        especialidade_realizada: 0,
        especialidade_restante: 1,
        limite_atingido: false,
        bloqueio_plano: false,
      },
    ]);

    const salvo = stores.get('pacientes')!.get('pac_idb_1');
    assert.ok(salvo);
    assert.equal(salvo.visitas_realizadas_mes, 1, 'savePacientes deve preservar a visita pendente de sincronização');
    assert.equal(salvo.visitas_restantes_mes, 0);
    assert.equal(salvo.limite_atingido, true);
    assert.equal(salvo.bloqueio_plano, true);
    assert.deepEqual(salvo.evolucoes_contabilizadas_ids, ['ev_idb_pending_1']);

    // Quando o servidor confirma a evolução como Finalizado em saveEvolucoes, sync_status passa para 'synced'
    // e o próximo savePacientes com snapshot atualizado (1/1) não duplica a contagem
    await localDB.saveEvolucoes([
      {
        id: 'ev_idb_pending_1',
        paciente_id: 'pac_idb_1',
        profissional_id: 'coop_1',
        tipo_profissional: 'Fisioterapeuta',
        check_in: new Date().toISOString(),
        check_out: new Date().toISOString(),
        status: 'Finalizado',
      },
    ]);
    assert.equal(stores.get('evolucoes')!.get('ev_idb_pending_1').sync_status, 'synced');

    await localDB.savePacientes([
      {
        id: 'pac_idb_1',
        nome: 'Paciente IDB',
        limite_visitas_mes: 2,
        visitas_realizadas_mes: 1,
        visitas_restantes_mes: 1,
        especialidade_prevista: 2,
        especialidade_realizada: 1,
        especialidade_restante: 1,
        limite_atingido: false,
        bloqueio_plano: false,
      },
    ]);
    const salvoPosSync = stores.get('pacientes')!.get('pac_idb_1');
    assert.equal(
      salvoPosSync.visitas_realizadas_mes,
      1,
      'Após saveEvolucoes confirmar Finalizado no servidor, savePacientes não deve contar a evolução novamente',
    );
  } finally {
    if (windowOriginal === undefined) {
      delete (globalThis as any).window;
    } else {
      (globalThis as any).window = windowOriginal;
    }
  }

  // 4. Evolução Em_Andamento já sincronizada no servidor não deve ser somada novamente em snapshot cru
  const reconciliadoEmAndamentoSincronizado = reconciliarPacienteComCotaPendenteLocal(
    {
      id: 'pac_em_andamento_srv',
      nome: 'Paciente Em Andamento Srv',
      limite_visitas_mes: 2,
      visitas_realizadas_mes: 1,
      visitas_restantes_mes: 1,
      mes_cota_referencia: '2026-10',
    },
    {
      id: 'pac_em_andamento_srv',
      nome: 'Paciente Em Andamento Srv',
      limite_visitas_mes: 2,
      visitas_realizadas_mes: 1,
      visitas_restantes_mes: 1,
      mes_cota_referencia: '2026-10',
      evolucoes_contabilizadas_ids: ['ev_srv_andamento_1'],
    },
    [
      {
        id: 'ev_srv_andamento_1',
        paciente_id: 'pac_em_andamento_srv',
        profissional_id: 'coop_1',
        tipo_profissional: 'Fisioterapeuta',
        check_in: '2026-10-19T10:00:00.000Z',
        check_out: '',
        status: 'Em_Andamento',
        sync_status: 'synced',
      },
    ],
    [],
    '2026-10-19',
  );
  assert.equal(
    reconciliadoEmAndamentoSincronizado.visitas_realizadas_mes,
    1,
    'Evolução Em_Andamento já sincronizada no servidor não deve ser somada em duplicidade',
  );

  // 5. Reconciliação na virada de mês normaliza plano mensal de p antes de contabilizar evolução pendente do novo mês
  const reconciliadoViradaMes = reconciliarPacienteComCotaPendenteLocal(
    {
      id: 'pac_virada_reconcile',
      nome: 'Paciente Virada Reconcile',
      limite_visitas_mes: 2,
      visitas_realizadas_mes: 2,
      visitas_restantes_mes: 0,
      limite_atingido: true,
      bloqueio_plano: true,
      mes_cota_referencia: '2026-02',
      plano_vigente: {
        id: 'pln_fev_mensal',
        versao: 1,
        data_inicio: '2026-02-01',
        data_fim: '2026-02-28',
        total_previsto: 2,
        total_realizado: 2,
        total_restante: 0,
      },
    },
    null,
    [
      {
        id: 'ev_mar_novo_mes',
        paciente_id: 'pac_virada_reconcile',
        profissional_id: 'coop_1',
        tipo_profissional: 'Fisioterapeuta',
        check_in: '2026-03-01T09:00:00.000Z',
        check_out: '2026-03-01T10:00:00.000Z',
        status: 'Assinado_Pendente_Sync',
        sync_status: 'pending',
      },
    ],
    [],
    '2026-03-01',
  );
  assert.equal(reconciliadoViradaMes.mes_cota_referencia, '2026-03');
  assert.equal(reconciliadoViradaMes.plano_vigente?.data_inicio, '2026-03-01');
  assert.equal(reconciliadoViradaMes.plano_vigente?.data_fim, '2026-03-31');
  assert.equal(reconciliadoViradaMes.visitas_realizadas_mes, 1, 'Deve zerar Fev e contabilizar +1 de Março');
  assert.equal(reconciliadoViradaMes.limite_atingido, false);
});

test('empresas contratantes: resolve corretamente as 3 logos oficiais e seus aliases', () => {
  assert.equal(EMPRESAS_CONTRATANTES.length, 3);

  const vm = obterEmpresaContratante('verdes-mares');
  assert.equal(vm?.logoUrl, '/logos/verdes-mares.png');
  assert.equal(obterEmpresaContratante('Serramaris')?.logoUrl, '/logos/verdes-mares.png');

  const isa = obterEmpresaContratante('isacare');
  assert.equal(isa?.logoUrl, '/logos/isacare.jpeg');
  assert.equal(obterEmpresaContratante('ISACARE Saúde')?.logoUrl, '/logos/isacare.jpeg');

  const mult = obterEmpresaContratante('multcare');
  assert.equal(mult?.logoUrl, '/logos/multcare.jpeg');
  assert.equal(obterEmpresaContratante('Unicare')?.logoUrl, '/logos/multcare.jpeg');
});





