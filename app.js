// Ajusta Aí - página do motorista. Fala só com a API (Cloudflare Worker); não há credencial aqui.
'use strict';

// GitHub Pages não deixa mandar header contra enquadramento, então a página se recusa a rodar em frame
if (window.top !== window.self) { document.documentElement.hidden = true; throw new Error('em frame'); }

var API_URL = 'https://brs-sheets-api.fluxodriverlba29-brs.workers.dev/';
var TURNSTILE_SITE_KEY = '0x4AAAAAAEFsELfUjO4wU2Ax'; // pública por design
var TURNSTILE_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
var LEITOR_SRC = 'https://cdn.jsdelivr.net/npm/html5-qrcode@2.3.8/html5-qrcode.min.js';
var LEITOR_HASH = 'sha384-c9d8RFSL+u3exBOJ4Yp3HUJXS4znl9f+z66d1y54ig+ea249SpqR+w1wyvXz/lk+';

var PADRAO_BR = /^BR26\d{10}[A-Z0-9]$/; // igual ao do worker
var MAX_BRS = 200;                       // igual ao do worker
var ESPERA_TOKEN = 45000;                // Android lento passa de 8s resolvendo o desafio

var motorista = null;   // { id, nome, stationNome }
var COLETADOS = [];
var passoAtual = 0;
var cameraFalhou = false;
var lanternaLigada = false;
var enviando = false;
var ultimoLido = { codigo: '', quando: 0 };
var AUDIO_CTX = null;

function $(id) { return document.getElementById(id); }
function plural(n, palavra) { return n + ' ' + palavra + (n === 1 ? '' : 's'); }

// ------- Armazenamento no aparelho (pode estar bloqueado: nunca derruba o fluxo) -------
function ler(chave) {
  try { return JSON.parse(localStorage.getItem(chave)); } catch (e) { return null; }
}
function gravar(chave, valor) {
  try {
    if (valor === null) localStorage.removeItem(chave);
    else localStorage.setItem(chave, JSON.stringify(valor));
    return true;
  } catch (e) { return false; }
}

function idDoAparelho() {
  var id = ler('ajustaai_aparelho');
  if (!id) {
    var bytes = crypto.getRandomValues(new Uint8Array(16));
    id = Array.prototype.map.call(bytes, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
    gravar('ajustaai_aparelho', id);
  }
  return id;
}

function chaveRascunho() { return 'ajustaai_rascunho_' + motorista.id; }
function salvarRascunho() {
  if (!motorista) return;
  if (!gravar(chaveRascunho(), COLETADOS.length ? COLETADOS : null) && COLETADOS.length) {
    mostrarToast('Este navegador não salva os códigos. Envia antes de fechar.', 'aviso');
  }
}
function carregarRascunho() {
  var salvos = ler(chaveRascunho());
  COLETADOS = Array.isArray(salvos)
    ? salvos.filter(function (c) { return PADRAO_BR.test(c); }).slice(0, MAX_BRS) : [];
  $('textoLote').value = ler(chaveTexto()) || '';
}
// o que foi digitado e ainda não entrou na lista também é guardado
function chaveTexto() { return 'ajustaai_texto_' + motorista.id; }
function salvarTexto() {
  if (motorista) gravar(chaveTexto(), $('textoLote').value || null);
}

// ------- Rede -------
function pedir(url, opcoes, prazo) {
  var controle = new AbortController();
  var timer = setTimeout(function () { controle.abort(); }, prazo);
  opcoes.signal = controle.signal;
  return fetch(url, opcoes)
    .then(function (r) {
      return r.json().then(function (corpo) { return { status: r.status, corpo: corpo }; });
    })
    .finally(function () { clearTimeout(timer); });
}

function carregarScript(src, integridade) {
  return new Promise(function (resolve, reject) {
    var s = document.createElement('script');
    var falhar = function () { clearTimeout(timer); s.remove(); reject(new Error('script ' + src)); };
    var timer = setTimeout(falhar, 20000);
    s.src = src;
    s.async = true;
    if (integridade) { s.integrity = integridade; s.crossOrigin = 'anonymous'; }
    s.onload = function () { clearTimeout(timer); resolve(); };
    s.onerror = falhar;
    document.head.appendChild(s);
  });
}

// ------- Turnstile -------
// O desafio começa assim que o motorista entra na coleta, não na hora do envio:
// enquanto ele bipa, o token fica pronto. Token vencido é renovado sozinho.
var turnstileId = null;
var turnstileCarregando = null;
var token = null;
var esperandoToken = [];

function prepararTurnstile() {
  if (turnstileId !== null || turnstileCarregando) return;
  turnstileCarregando = (window.turnstile ? Promise.resolve() : carregarScript(TURNSTILE_SRC))
    .then(function () {
      turnstileId = window.turnstile.render('#turnstileBox', {
        sitekey: TURNSTILE_SITE_KEY,
        action: 'enviar',
        appearance: 'interaction-only', // só aparece se precisar de um toque
        'refresh-expired': 'auto',
        retry: 'auto',
        callback: function (novo) {
          token = novo;
          $('statusSeguranca').textContent = '';
          esperandoToken.splice(0).forEach(function (f) { f(novo); });
        },
        'expired-callback': function () { token = null; },
        'timeout-callback': function () { renovarTurnstile(); },
        'error-callback': function (codigo) {
          token = null;
          console.warn('turnstile', codigo);
          return true; // o próprio widget tenta de novo
        },
        'before-interactive-callback': function () {
          $('statusSeguranca').textContent = 'Toque na caixa abaixo para confirmar.';
        },
        'after-interactive-callback': function () { $('statusSeguranca').textContent = ''; }
      });
    })
    .catch(function (e) { console.warn(e); })
    .then(function () { turnstileCarregando = null; });
}

function renovarTurnstile() {
  token = null;
  if (turnstileId !== null) window.turnstile.reset(turnstileId);
}

function obterToken() {
  prepararTurnstile();
  if (token) return Promise.resolve(token);
  return new Promise(function (resolve) {
    var entregar = function (valor) { clearTimeout(timer); resolve(valor); };
    var timer = setTimeout(function () {
      esperandoToken = esperandoToken.filter(function (f) { return f !== entregar; });
      resolve(null);
    }, ESPERA_TOKEN);
    esperandoToken.push(entregar);
  });
}

// ------- Navegação -------
function mostrarPasso(passo) {
  passoAtual = passo;
  document.querySelectorAll('.step').forEach(function (s) { s.classList.remove('ativo'); });
  var secao = $(passo === 'final' ? 'step-final' : 'step-' + passo);
  secao.classList.add('ativo');
  document.querySelectorAll('#barraProgresso i').forEach(function (i) {
    var p = parseInt(i.getAttribute('data-passo'), 10);
    i.classList.toggle('feita', typeof passo === 'number' && p <= passo);
  });
  $('rodapeEnvio').style.display = (passo === 2) ? 'block' : 'none';
  document.body.classList.toggle('coletando', passo === 2);
  window.scrollTo(0, 0);
  if (passo === 1) prepararPassoBusca();
  if (passo === 2) { cameraFalhou = false; mostrarErroCamera(); prepararTurnstile(); renderizarLista(false); enviarPendente(); }
  ajustarCamera();
  var foco = passo === 1 && !motorista ? $('inputBusca') : secao.querySelector('h1');
  if (foco && passo !== 0) foco.focus({ preventScroll: true });
}

// o botão voltar do celular volta um passo em vez de sair do app
// "substituir" troca a tela atual no histórico: da tela final, voltar não reabre o envio
function irPara(passo, substituir) {
  history[substituir ? 'replaceState' : 'pushState']({ passo: passo }, '');
  mostrarPasso(passo);
}
window.addEventListener('popstate', function (e) {
  var passo = e.state ? e.state.passo : 0;
  if (passo === 2 && !motorista) passo = 1;
  mostrarPasso(passo);
});

// ------- Passo 1: identificação por ID -------
var buscaAtual = 0;

function prepararPassoBusca() {
  limparBusca();
  $('blocoBusca').hidden = !!motorista;
  $('btnTrocarMotorista').hidden = !motorista;
  if (motorista) mostrarMotorista(motorista, 'Continuar como ');
}

function limparBusca() {
  buscaAtual++; // resposta de busca em andamento passa a ser ignorada
  $('listaResultados').textContent = '';
  $('avisoBusca').hidden = true;
  $('carregandoMotoristas').hidden = true;
  $('btnBuscar').disabled = false;
}

function avisarBusca(texto) {
  $('avisoBusca').textContent = texto;
  $('avisoBusca').hidden = false;
}

function buscarPorId() {
  var id = $('inputBusca').value.trim();
  limparBusca();
  if (!id) return avisarBusca('Digite o seu ID.');
  var minha = buscaAtual;
  $('carregandoMotoristas').hidden = false;
  $('btnBuscar').disabled = true;
  pedir(API_URL + '?action=buscarMotorista&q=' + encodeURIComponent(id), {}, 20000)
    .then(function (r) {
      if (minha !== buscaAtual) return;
      limparBusca();
      if (r.status !== 200) return avisarBusca(r.corpo.erro || 'Não deu pra buscar agora. Tenta de novo.');
      var achado = (r.corpo.motoristas || []).filter(function (m) { return m.id === id; })[0];
      if (!achado) return avisarBusca('ID não encontrado. Confere os números.');
      mostrarMotorista(achado, 'Sou eu: ');
    })
    .catch(function () {
      if (minha !== buscaAtual) return;
      limparBusca();
      avisarBusca('Sem resposta. Confere a internet e tenta de novo.');
    });
}

function mostrarMotorista(info, prefixo) {
  var btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'resultado';
  var avatar = document.createElement('span');
  avatar.className = 'avatar';
  avatar.textContent = info.nome.trim().charAt(0).toUpperCase() || '?';
  var texto = document.createElement('span');
  var nome = document.createElement('b');
  nome.textContent = prefixo + info.nome;
  var detalhe = document.createElement('span');
  detalhe.textContent = 'ID: ' + info.id + (info.stationNome ? ' · ' + info.stationNome : '');
  texto.appendChild(nome);
  texto.appendChild(detalhe);
  btn.appendChild(avatar);
  btn.appendChild(texto);
  btn.onclick = function () { selecionarMotorista(info); };
  $('listaResultados').textContent = '';
  $('listaResultados').appendChild(btn);
}

// com envio em andamento a identidade não muda: a resposta mexe no rascunho de quem enviou
function aguardandoEnvio() {
  if (enviando) mostrarToast('Espera o envio terminar.', 'aviso');
  return enviando;
}

function selecionarMotorista(info) {
  if (aguardandoEnvio()) return;
  if (!motorista || motorista.id !== info.id) $('textoLote').value = '';
  motorista = { id: info.id, nome: info.nome, stationNome: info.stationNome || '' };
  gravar('ajustaai_motorista', motorista);
  carregarRascunho();
  preencherMotorista();
  irPara(2);
}

function preencherMotorista() {
  $('avatarDriver').textContent = motorista.nome.trim().charAt(0).toUpperCase() || '?';
  $('nomeDriverColeta').textContent = motorista.nome;
  $('stationDriverColeta').textContent = motorista.stationNome || 'Estação não identificada';
  $('subtituloHeader').textContent = 'Oi, ' + motorista.nome.split(' ')[0] + '! Bora ajustar sua rota.';
}

function esquecerMotorista() {
  if (aguardandoEnvio()) return;
  gravar('ajustaai_motorista', null); // o rascunho dele continua salvo
  motorista = null;
  COLETADOS = [];
  $('textoLote').value = '';
  $('inputBusca').value = '';
  $('subtituloHeader').textContent = 'Shopee Motoristas · pacotes fora de rota';
  prepararPassoBusca();
  $('inputBusca').focus();
}

// ------- Passo 2: câmera -------
// start() e stop() são assíncronos: as mudanças entram numa fila, uma de cada vez
var leitor = null;
var leitorCarregando = null;
var filaCamera = Promise.resolve();

function cameraDesejada() {
  return passoAtual === 2 && !cameraFalhou && !enviando && !document.hidden;
}

function ajustarCamera() {
  filaCamera = filaCamera.then(sincronizarCamera).catch(function (e) { console.warn(e); });
}

function carregarLeitor() {
  if (window.Html5Qrcode) return Promise.resolve();
  leitorCarregando = leitorCarregando || carregarScript(LEITOR_SRC, LEITOR_HASH)
    .catch(function (e) { leitorCarregando = null; throw e; });
  return leitorCarregando;
}

function sincronizarCamera() {
  if (!cameraDesejada()) return pararCamera();
  if (leitor) return;
  return carregarLeitor().then(function () {
    if (!cameraDesejada()) return;
    var novo = new window.Html5Qrcode('leitor');
    return novo.start(
      { facingMode: 'environment' },
      {
        fps: 10,
        aspectRatio: 1.25,
        qrbox: function (largura, altura) {
          return {
            width: Math.max(50, Math.floor(Math.min(260, largura * 0.9))),
            height: Math.max(50, Math.floor(Math.min(150, altura * 0.8)))
          };
        }
      },
      aoLerCodigo,
      function () {}
    ).then(function () {
      leitor = novo;
      prepararLanterna();
      // se mudou de ideia enquanto a permissão estava aberta, desliga agora
      if (!cameraDesejada()) return pararCamera();
    });
  }).catch(function (e) {
    console.warn(e);
    if (!cameraDesejada()) return;
    cameraFalhou = true;
    mostrarErroCamera();
  });
}

function pararCamera() {
  if (!leitor) return;
  var atual = leitor;
  leitor = null;
  $('btnLanterna').hidden = true;
  return atual.stop().then(function () { atual.clear(); });
}

document.addEventListener('visibilitychange', ajustarCamera);

function mostrarErroCamera() {
  $('cameraStage').classList.toggle('falhou', cameraFalhou);
  $('cameraErro').hidden = !cameraFalhou;
  document.querySelector('.dica-camera').hidden = cameraFalhou;
}

// o botão só aparece se a câmera do aparelho tiver lanterna controlável pelo navegador
function recursoLanterna() {
  try {
    var recurso = leitor.getRunningTrackCameraCapabilities().torchFeature();
    return recurso.isSupported() ? recurso : null;
  } catch (e) { return null; }
}
function prepararLanterna() {
  lanternaLigada = false;
  $('btnLanterna').setAttribute('aria-pressed', 'false');
  $('btnLanterna').hidden = !recursoLanterna();
}
function alternarLanterna() {
  var camera = leitor;
  var recurso = camera && recursoLanterna();
  if (!recurso) return;
  var ligar = !lanternaLigada;
  $('btnLanterna').disabled = true;
  recurso.apply(ligar).then(function () {
    if (camera !== leitor) return;
    lanternaLigada = ligar;
    $('btnLanterna').setAttribute('aria-pressed', String(ligar));
  }).catch(function () { mostrarToast('Não deu pra usar a lanterna.', 'erro'); })
    .then(function () { $('btnLanterna').disabled = false; });
}

// ------- Passo 2: códigos -------
function aoLerCodigo(textoBruto) {
  var codigo = (textoBruto || '').trim().toUpperCase();
  var agora = Date.now();
  if (codigo === ultimoLido.codigo && (agora - ultimoLido.quando) < 2000) return;
  ultimoLido = { codigo: codigo, quando: agora };
  var motivo = adicionarCodigo(codigo);
  beep(!motivo);
  if (motivo) return mostrarToast(motivo + ': ' + codigo.slice(0, 20), motivo === 'Já bipado' ? 'aviso' : 'erro');
  piscarCamera();
  salvarRascunho();
  renderizarLista(true);
}

// devolve o motivo da recusa, ou '' se entrou na lista
function adicionarCodigo(codigo) {
  if (enviando || !motorista) return 'Aguarde o envio';
  if (!PADRAO_BR.test(codigo)) return 'Código inválido';
  if (COLETADOS.indexOf(codigo) !== -1) return 'Já bipado';
  if (COLETADOS.length >= MAX_BRS) return 'Limite de ' + MAX_BRS + ', envie estes primeiro';
  COLETADOS.unshift(codigo);
  return '';
}

function adicionarLote() {
  var partes = $('textoLote').value.split(/[\s,;]+/).map(function (s) { return s.trim().toUpperCase(); }).filter(Boolean);
  var adicionados = 0, repetidos = 0, sobraram = [];
  partes.forEach(function (codigo) {
    var motivo = adicionarCodigo(codigo);
    if (!motivo) adicionados++;
    else if (motivo === 'Já bipado') repetidos++;
    else sobraram.push(codigo);
  });
  // o que não entrou continua no campo pra corrigir
  $('textoLote').value = sobraram.join('\n');
  salvarTexto();
  if (!partes.length) return;
  salvarRascunho();
  renderizarLista(adicionados > 0);
  beep(adicionados > 0);
  var msg = plural(adicionados, 'adicionado');
  if (repetidos) msg += ', ' + plural(repetidos, 'repetido');
  if (sobraram.length) {
    msg += COLETADOS.length >= MAX_BRS
      ? '. Limite de ' + MAX_BRS + ': os demais ficaram no campo'
      : ', ' + sobraram.length + ' com erro no campo';
  }
  mostrarToast(msg, adicionados ? 'sucesso' : 'erro');
}

function removerBr(codigo) {
  if (enviando) return;
  COLETADOS = COLETADOS.filter(function (c) { return c !== codigo; });
  salvarRascunho();
  renderizarLista(false);
}

function renderizarLista(destacarNovo) {
  var lista = $('listaBrs');
  $('btnDesfazer').hidden = !COLETADOS.length;
  $('step-2').classList.toggle('com-codigos', COLETADOS.length > 0);
  atualizarAvisoRede();
  $('contadorBrs').textContent = COLETADOS.length;
  $('pluralBrs').textContent = COLETADOS.length === 1 ? '' : 's';
  if (!enviando) {
    $('btnEnviar').disabled = COLETADOS.length === 0;
    $('btnEnviar').textContent = 'Enviar ' + plural(COLETADOS.length, 'pacote');
  }
  lista.textContent = '';
  if (!COLETADOS.length) {
    var vazia = document.createElement('div');
    vazia.className = 'lista-vazia';
    vazia.textContent = 'Nenhum código bipado ainda.';
    lista.appendChild(vazia);
    return;
  }
  COLETADOS.forEach(function (codigo, i) {
    var item = document.createElement('div');
    item.className = 'item-br' + (destacarNovo && i === 0 ? ' novo' : '');
    var texto = document.createElement('span');
    texto.className = 'codigo';
    texto.textContent = codigo;
    var remover = document.createElement('button');
    remover.type = 'button';
    remover.className = 'remover';
    remover.textContent = '✕';
    remover.setAttribute('aria-label', 'Remover ' + codigo);
    remover.onclick = function () { removerBr(codigo); };
    item.appendChild(texto);
    item.appendChild(remover);
    lista.appendChild(item);
  });
}

function piscarCamera() {
  var el = $('cameraStage');
  el.classList.remove('sucesso');
  void el.offsetWidth;
  el.classList.add('sucesso');
}

function tocarTom(freq, duracao, atraso) {
  var t0 = AUDIO_CTX.currentTime + atraso;
  var osc = AUDIO_CTX.createOscillator();
  var gain = AUDIO_CTX.createGain();
  osc.frequency.value = freq;
  osc.connect(gain); gain.connect(AUDIO_CTX.destination);
  gain.gain.setValueAtTime(0.15, t0);
  osc.start(t0);
  osc.stop(t0 + duracao);
}

function beep(sucesso) {
  try {
    AUDIO_CTX = AUDIO_CTX || new (window.AudioContext || window.webkitAudioContext)();
    if (AUDIO_CTX.state === 'suspended') AUDIO_CTX.resume();
    if (sucesso) tocarTom(880, 0.09, 0);
    else { tocarTom(220, 0.1, 0); tocarTom(220, 0.1, 0.14); } // bip duplo grave = recusado
  } catch (e) {}
}

var toastTimer;
function mostrarToast(msg, tipo) {
  var el = $('toast');
  el.textContent = msg;
  el.className = 'toast mostrar' + (tipo ? ' ' + tipo : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { el.classList.remove('mostrar'); }, tipo === 'erro' || tipo === 'aviso' ? 6000 : 2500);
}

// ------- Envio -------
// Se o pedido nem saiu do aparelho por falta de internet, fica anotado QUAIS códigos o
// motorista mandou enviar, e só esses saem sozinhos quando a conexão voltar. Pedido que
// saiu e ficou sem resposta não é repetido sozinho.
var pendentesNaMemoria = {}; // vale mesmo com o armazenamento do navegador bloqueado
var reconectou = false;

function chavePendente() { return 'ajustaai_pendente_' + motorista.id; }
// códigos autorizados que ainda estão na lista
function codigosPendentes() {
  if (!motorista) return [];
  var salvos = pendentesNaMemoria[motorista.id] || ler(chavePendente());
  return Array.isArray(salvos) ? COLETADOS.filter(function (c) { return salvos.indexOf(c) !== -1; }) : [];
}
function marcarPendente(lote) {
  if (lote) pendentesNaMemoria[motorista.id] = lote;
  else delete pendentesNaMemoria[motorista.id];
  var salvo = gravar(chavePendente(), lote);
  atualizarAvisoRede();
  return salvo;
}
function atualizarAvisoRede() {
  var texto = '';
  var n = codigosPendentes().length;
  if (navigator.onLine === false) {
    texto = n
      ? 'Sem internet. ' + plural(n, 'pacote') + (n === 1 ? ' sai' : ' saem') + ' sozinho' + (n === 1 ? '' : 's') + ' quando voltar, com o app aberto.'
      : 'Sem internet. Pode continuar bipando.';
  }
  $('avisoRede').textContent = texto;
}
function deixarPendente(lote) {
  var salvo = marcarPendente(lote);
  mostrarToast(salvo
    ? 'Sem internet. Seus códigos estão salvos e serão enviados quando ela voltar.'
    : 'Sem internet. Deixe esta tela aberta: este navegador não salva os códigos.', 'aviso');
}
function enviarPendente() {
  atualizarAvisoRede();
  if (passoAtual !== 2 || document.hidden || navigator.onLine === false || enviando) return;
  var lote = codigosPendentes();
  if (lote.length) enviarBrs(lote);
}
window.addEventListener('online', function () { reconectou = true; renovarTurnstile(); enviarPendente(); });
window.addEventListener('offline', atualizarAvisoRede);
document.addEventListener('visibilitychange', enviarPendente);

// "autorizados": só no envio automático; no toque do botão vai a lista inteira
function enviarBrs(autorizados) {
  if (enviando || !COLETADOS.length || !motorista) return;
  var lote = autorizados || COLETADOS.slice();
  if (navigator.onLine === false) return deixarPendente(lote);
  enviando = true;
  reconectou = false;
  var pedidoSaiu = false;
  var btn = $('btnEnviar');
  btn.disabled = true;
  ajustarCamera();

  function terminar(mensagem) {
    enviando = false;
    renderizarLista(false);
    ajustarCamera();
    // falha antes de o pedido sair, por queda de rede: fica agendado
    if (!pedidoSaiu && (navigator.onLine === false || reconectou)) {
      deixarPendente(lote);
      if (navigator.onLine !== false) setTimeout(enviarPendente, 0);
      return;
    }
    marcarPendente(null); // daqui em diante, tentar de novo é decisão do motorista
    if (mensagem) mostrarToast(mensagem, 'erro');
  }

  function tentar(restantes) {
    btn.textContent = 'Verificando segurança...';
    return obterToken().then(function (tk) {
      if (!tk) {
        renovarTurnstile();
        return terminar('A verificação demorou demais. Seus códigos estão salvos: confere a internet e toca em enviar de novo.');
      }
      btn.textContent = 'Enviando...';
      pedidoSaiu = true;
      return pedir(API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'enviarBrs',
          turnstileToken: tk,
          payload: { driverId: motorista.id, aparelho: idDoAparelho(), brs: lote }
        })
      }, 60000).then(function (r) {
        renovarTurnstile(); // cada token vale uma vez
        if (r.corpo.codigo === 'turnstile') {
          pedidoSaiu = false; // o servidor recusou antes de gravar
          if (restantes > 0) return tentar(restantes - 1);
        }
        concluir(r.corpo);
      });
    });
  }

  function concluir(resp) {
    var novos = resp.gravados || 0;
    var antigos = resp.jaRegistrados || [];
    // o que já está registrado sai da lista; o resto continua pra tentar de novo
    // resposta sem a lista (API antiga): só dá pra limpar se o lote inteiro foi gravado
    var resolvidos = (resp.registrados || (novos === lote.length ? lote : [])).concat(antigos);
    if (!resp.registrados && novos && novos < lote.length) {
      return terminar(novos + ' de ' + lote.length + ' registrados. Não sabemos quais: a lista foi mantida.');
    }
    if (!resolvidos.length) return terminar(resp.erro || 'Não deu pra enviar agora. Seus códigos estão salvos.');

    COLETADOS = COLETADOS.filter(function (c) { return resolvidos.indexOf(c) === -1; });
    salvarRascunho();
    var texto = novos
      ? plural(novos, 'pacote') + (novos === 1 ? ' registrado' : ' registrados') + ' com sucesso.'
      : 'Nenhum pacote novo.';
    if (antigos.length) texto += ' ' + antigos.length + (antigos.length === 1 ? ' já estava registrado.' : ' já estavam registrados.');
    var emAndamento = (resp.emAndamento || []).length;
    if (emAndamento) texto += ' ' + emAndamento + ' em processamento: envie de novo em 2 minutos.';
    else if (COLETADOS.length) texto += ' ' + COLETADOS.length + ' ainda na lista, sem envio.';
    $('descFinal').textContent = texto;
    mostrarResumo(resp.registrados || (novos ? lote : []), antigos);
    marcarPendente(null);
    var total = (parseInt(ler('ajustaai_total_bipados'), 10) || 0) + novos;
    gravar('ajustaai_total_bipados', total);
    if (total > 0) {
      $('totalPessoal').textContent = total;
      $('contadorPessoal').style.display = 'inline-flex';
    }
    enviando = false;
    irPara('final', passoAtual === 2); // fora da coleta, não apaga a tela atual do histórico
  }

  tentar(1).catch(function (e) {
    console.warn(e);
    renovarTurnstile();
    terminar('Não confirmamos se chegou. Seus códigos estão salvos: toca em enviar de novo, o que já foi gravado não duplica.');
  });
}

// ------- Tela final -------
function mostrarResumo(registrados, antigos) {
  var caixa = $('resumoFinal');
  caixa.textContent = '';
  [['Registrados agora', registrados], ['Já estavam registrados', antigos]].forEach(function (grupo) {
    if (!grupo[1].length) return;
    var titulo = document.createElement('h2');
    titulo.textContent = grupo[0] + ' (' + grupo[1].length + ')';
    var lista = document.createElement('ul');
    grupo[1].forEach(function (codigo) {
      var item = document.createElement('li');
      item.textContent = codigo;
      lista.appendChild(item);
    });
    caixa.appendChild(titulo);
    caixa.appendChild(lista);
  });
}

// ------- Ligações -------
$('btnComecar').onclick = function () { irPara(1); };
$('btnBuscar').onclick = buscarPorId;
$('inputBusca').addEventListener('input', limparBusca);
$('inputBusca').addEventListener('keydown', function (e) { if (e.key === 'Enter') buscarPorId(); });
$('btnTrocarMotorista').onclick = esquecerMotorista;
$('btnDica').onclick = function () {
  this.setAttribute('aria-expanded', $('dicaMotivo').classList.toggle('aberta'));
};
$('btnNaoSouEu').onclick = function () {
  if (aguardandoEnvio()) return;
  irPara(1);
  esquecerMotorista();
};
$('btnLanterna').onclick = alternarLanterna;
$('btnTentarCamera').onclick = function () { cameraFalhou = false; mostrarErroCamera(); ajustarCamera(); };
$('btnDesfazer').onclick = function () {
  if (!COLETADOS.length) return;
  var codigo = COLETADOS[0];
  removerBr(codigo);
  mostrarToast('Removido: ' + codigo, 'aviso');
};
$('textoLote').addEventListener('keydown', function (e) {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); adicionarLote(); }
});
$('btnAdicionar').onclick = adicionarLote;
$('textoLote').addEventListener('input', salvarTexto);
$('btnEnviar').onclick = function () { enviarBrs(); };
$('btnRecomecar').onclick = function () { irPara(2, true); };

// ------- Início: se já se identificou e deixou códigos sem enviar, volta direto pra eles -------
history.replaceState({ passo: 0 }, '');
(function () {
  var salvo = ler('ajustaai_motorista');
  if (!salvo || typeof salvo.id !== 'string' || typeof salvo.nome !== 'string') return;
  motorista = salvo;
  carregarRascunho();
  preencherMotorista();
  irPara(1); // fica no histórico: o botão voltar leva à troca de motorista
  irPara(2);
  if (COLETADOS.length && !enviando) {
    mostrarToast(plural(COLETADOS.length, 'código') + (COLETADOS.length === 1 ? ' recuperado' : ' recuperados') + ', ainda sem envio.', 'aviso');
  }
})();
