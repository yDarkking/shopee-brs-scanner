// Testes da página num Chrome em tela de celular, com API e Turnstile simulados: npm test
import fs from 'fs';
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';

const DIR = new URL('../', import.meta.url);
const SITE = 'https://ydarkking.github.io/shopee-brs-scanner/';
const API = 'https://brs-sheets-api.fluxodriverlba29-brs.workers.dev/';
const br = (n) => 'BR26' + String(n).padStart(10, '0') + 'A';
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
let atrasoToken = 100, respostaPost, posts = [], derrubarPost = false, problemas = [];

const turnstileFalso = `(function(){var o,n=0,t;function solve(){clearTimeout(t);t=setTimeout(function(){o.callback('tok'+(++n))},window.__atraso)}
window.turnstile={render:function(_,op){o=op;solve();return 'w'},reset:solve}})()`;

const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true,
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--no-sandbox']
});
await browser.defaultBrowserContext().overridePermissions('https://ydarkking.github.io', ['camera']);
const page = await browser.newPage();
await page.setViewport({ width: 360, height: 740, isMobile: true, hasTouch: true });
page.on('pageerror', (e) => problemas.push('pageerror ' + e.message));
page.on('console', (m) => { if (/Content Security Policy|integrity/i.test(m.text())) problemas.push(m.text()); });
await page.setRequestInterception(true);
const cors = { 'Access-Control-Allow-Origin': 'https://ydarkking.github.io', 'Access-Control-Allow-Headers': 'Content-Type' };
page.on('request', async (req) => {
  const u = req.url();
  if (u.startsWith(SITE)) {
    const nome = new URL(u).pathname.split('/').pop() || 'index.html';
    return req.respond({ status: 200, contentType: nome.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8', body: fs.readFileSync(new URL(nome, DIR)) });
  }
  if (u.startsWith('https://challenges.cloudflare.com/')) {
    return req.respond({ status: 200, contentType: 'text/javascript', body: `window.__atraso=${atrasoToken};` + turnstileFalso });
  }
  if (u.startsWith(API)) {
    if (req.method() === 'OPTIONS') return req.respond({ status: 204, headers: cors });
    if (req.method() === 'GET') {
      const q = new URL(u).searchParams.get('q');
      return req.respond({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ motoristas: q === '1000' ? [{ id: '1000', nome: 'Joana P.', stationNome: 'Hub Teste' }] : [] }) });
    }
    const corpo = JSON.parse(req.postData());
    posts.push(corpo);
    if (derrubarPost) return req.abort();
    const [status, resp] = respostaPost(corpo);
    return req.respond({ status, headers: cors, contentType: 'application/json', body: JSON.stringify(resp) });
  }
  req.continue();
});

const texto = (s) => page.$eval(s, (e) => e.textContent);
const clicar = (s) => page.$eval(s, (e) => e.click());
const esperar = (fn, ms = 30000) => page.waitForFunction(fn, { timeout: ms });
const lote = async (codigos) => { await page.$eval('#textoLote', (e, v) => { e.value = v; }, codigos.join('\n')); await clicar('#btnAdicionar'); };
const ok = (m) => console.log('ok  ', m);
const aceitar = (c) => [200, { gravados: c.payload.brs.length, registrados: c.payload.brs, jaRegistrados: [], invalidos: [], emAndamento: [] }];

await page.goto(SITE, { waitUntil: 'load' });
await clicar('#btnComecar');
await page.type('#inputBusca', '9999'); await page.keyboard.press('Enter');
await esperar(() => document.querySelector('#avisoBusca').textContent.includes('não encontrado'));
await page.$eval('#inputBusca', (e) => { e.value = ''; });
await page.type('#inputBusca', '1000'); await clicar('#btnBuscar');
await page.waitForSelector('.resultado');
assert.match(await texto('.resultado'), /Joana P\./); ok('busca por ID completo');

atrasoToken = 12000; // mais que os 8 s de antes
await clicar('.resultado');
await esperar(() => document.querySelector('#leitor video') && document.querySelector('#leitor video').readyState > 1);
ok('câmera abre com a biblioteca real (SRI e CSP aceitos)');
await page.type('#textoLote', br(50)); await page.keyboard.press('Enter');
assert.equal(await texto('#btnEnviar'), 'Enviar 1 pacote');
assert.ok(await page.$('#leitor video')); ok('digita um código com a câmera ligada');
await clicar('#btnDesfazer');
assert.equal(await texto('#contadorBrs'), '0'); ok('desfazer último');
assert.equal(await page.$eval('#btnLanterna', (e) => e.hidden), true); ok('lanterna escondida quando a câmera não tem');
assert.equal(await page.$eval('body', (e) => e.classList.contains('coletando')), true);

await lote([br(1), br(2), br(2), 'errado']);
assert.equal(await texto('#btnEnviar'), 'Enviar 2 pacotes');
assert.equal(await page.$eval('#textoLote', (e) => e.value), 'ERRADO'); ok('lote: repetido ignorado, inválido fica no campo');

await page.reload({ waitUntil: 'load' });
await esperar(() => document.querySelector('#step-2.ativo') && document.querySelector('#btnEnviar').textContent === 'Enviar 2 pacotes');
ok('recarregar não perde os códigos');

respostaPost = aceitar;
await clicar('#btnEnviar'); await dormir(500);
assert.equal(await texto('#btnEnviar'), 'Verificando segurança...');
await page.waitForSelector('#step-final.ativo', { timeout: 30000 });
assert.ok(posts.at(-1).turnstileToken); assert.ok(posts.at(-1).payload.aparelho.length >= 8);
ok('desafio de 12 s: espera o token e envia');
assert.match(await texto('#resumoFinal'), /Registrados agora \(2\)/); ok('tela final lista os códigos');

atrasoToken = 100;
await clicar('#btnRecomecar');
await lote([br(3)]);
derrubarPost = true; await clicar('#btnEnviar');
await esperar(() => document.querySelector('#toast').textContent.includes('Não confirmamos'));
assert.equal(await texto('#btnEnviar'), 'Enviar 1 pacote'); ok('resposta perdida mantém o código');
derrubarPost = false;

let n = posts.length;
respostaPost = (c) => posts.length === n + 1 ? [400, { gravados: 0, codigo: 'turnstile', erro: 'x' }] : aceitar(c);
await clicar('#btnEnviar'); await page.waitForSelector('#step-final.ativo');
assert.equal(posts.length, n + 2); assert.notEqual(posts.at(-1).turnstileToken, posts.at(-2).turnstileToken);
ok('token recusado: tenta de novo sozinho com token novo');

await clicar('#btnRecomecar'); await lote([br(4)]);
respostaPost = () => [403, { gravados: 0, codigo: 'origem', erro: 'Não foi possível usar o app nesta conexão.' }];
await clicar('#btnEnviar');
await esperar(() => document.querySelector('#toast').textContent.includes('nesta conexão'));
assert.equal(await texto('#btnEnviar'), 'Enviar 1 pacote'); ok('recusa mostra o motivo e mantém o lote');

respostaPost = (c) => [200, { gravados: 0, registrados: [], jaRegistrados: c.payload.brs, erro: 'já' }];
await clicar('#btnEnviar'); await page.waitForSelector('#step-final.ativo');
assert.match(await texto('#descFinal'), /já estava registrado/); ok('já registrado limpa a lista');

await clicar('#btnRecomecar');
await lote(Array.from({ length: 205 }, (_, i) => br(100 + i)));
assert.equal(await texto('#btnEnviar'), 'Enviar 200 pacotes');
assert.equal((await page.$eval('#textoLote', (e) => e.value)).split('\n').length, 5); ok('limite de 200 com os excedentes preservados');

await page.goBack(); await page.waitForSelector('#step-1.ativo');
assert.match(await texto('.resultado'), /Continuar como Joana/); ok('botão voltar e motorista lembrado');
assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true); ok('sem rolagem horizontal em 360 px');
await clicar('.resultado'); await page.waitForSelector('#step-2.ativo');


atrasoToken = 100;
await page.reload({ waitUntil: 'load' });
await page.waitForSelector('#step-2.ativo');
assert.equal((await page.$eval('#textoLote', (e) => e.value)).split('\n').length, 5); ok('texto pendente sobrevive ao recarregar');
respostaPost = () => [200, { gravados: 3 }];
await clicar('#btnEnviar');
await esperar(() => document.querySelector('#toast').textContent.includes('3 de 200'));
assert.equal(await texto('#btnEnviar'), 'Enviar 200 pacotes'); ok('API antiga com resultado parcial mantém a lista');
respostaPost = aceitar; n = posts.length;
await clicar('#btnEnviar');
await page.goBack(); await page.waitForSelector('#step-1.ativo');
await clicar('#btnTrocarMotorista');
assert.match(await texto('.resultado'), /Joana/);
await page.waitForSelector('#step-final.ativo');
assert.equal(posts.at(-1).payload.driverId, '1000'); ok('não troca de motorista durante o envio');

await clicar('#btnRecomecar'); await lote([br(900)]);
n = posts.length;
await page.setOfflineMode(true);
await clicar('#btnEnviar');
await esperar(() => document.querySelector('#avisoRede').textContent.includes('1 pacote sai sozinho'));
assert.equal(posts.length, n);
await page.setOfflineMode(false);
await page.waitForSelector('#step-final.ativo');
assert.equal(posts.length, n + 1); assert.deepEqual(posts.at(-1).payload.brs, [br(900)]); ok('sem internet: envia sozinho quando volta, uma vez só');

// só sai sozinho o que foi mandado enviar
await clicar('#btnRecomecar'); await lote([br(901)]); n = posts.length;
await page.setOfflineMode(true); await clicar('#btnEnviar');
await lote([br(902)]);
await page.setOfflineMode(false);
await page.waitForSelector('#step-final.ativo');
assert.deepEqual(posts.at(-1).payload.brs, [br(901)]); ok('código bipado depois do pedido não vai junto');
await clicar('#btnRecomecar');
assert.equal(await texto('#btnEnviar'), 'Enviar 1 pacote');

n = posts.length;
await page.setOfflineMode(true); await clicar('#btnEnviar');
await clicar('#btnDesfazer'); await lote([br(903)]);
await page.setOfflineMode(false); await dormir(1500);
assert.equal(posts.length, n); ok('apagar os códigos pedidos cancela o envio automático');

// reconexão com a pessoa fora da coleta: envia ao voltar pra ela
await page.setOfflineMode(true); await clicar('#btnEnviar');
await page.goBack(); await page.waitForSelector('#step-1.ativo');
await page.setOfflineMode(false); await dormir(1000);
assert.equal(posts.length, n);
await clicar('.resultado');
await page.waitForSelector('#step-final.ativo');
assert.equal(posts.length, n + 1); ok('pendência é enviada ao voltar pra coleta');

await clicar('#btnRecomecar'); await lote([br(904)]); n = posts.length;
derrubarPost = true; await clicar('#btnEnviar');
await esperar(() => document.querySelector('#toast').textContent.includes('Não confirmamos'));
derrubarPost = false;
await page.evaluate(() => window.dispatchEvent(new Event('online'))); await dormir(1500);
assert.equal(posts.length, n + 1); ok('pedido sem resposta não é repetido sozinho');

await page.reload({ waitUntil: 'load' });
await page.waitForSelector('#step-2.ativo'); ok('quem já se identificou abre direto na coleta');
await page.screenshot({ path: 'test/tela-coleta.png' });
await clicar('#btnNaoSouEu'); await page.waitForSelector('#step-1.ativo');
assert.equal(await page.$eval('#blocoBusca', (e) => e.hidden), false); ok('"Não sou eu" volta pra busca');

// a biblioteca rejeita o play() pendente quando o vídeo é removido; é inofensivo
const graves = problemas.filter((p) => !p.includes('The play() request was interrupted'));
console.log('avisos de play() interrompido:', problemas.length - graves.length);
assert.deepEqual(graves, []); ok('sem erros de página, CSP ou integridade');
await browser.close();
console.log('todos passaram');
