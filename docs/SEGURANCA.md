# Segurança do Diagramico

Revisão feita em 2026-10-13 ao editor (`app/index.html`) e à landing (`index.html`). Não substitui uma auditoria externa.

## O que está em jogo

Hoje o Diagramico é só cliente: não há contas, nem servidor, nem pedidos de rede com dados do utilizador. Os diagramas ficam no `localStorage` do browser e só saem dele se o utilizador os exportar ou partilhar a ligação `#d=…` (o fragmento, depois do `#`, nunca é enviado a um servidor). O risco realista é, por isso, **código malicioso a correr na página** (XSS) ou **dados externos que a app aceita sem validar** (ligações de partilha, ficheiros importados).

## Verificações e resultado

| Área | Resultado |
|---|---|
| **XSS por `innerHTML`** | Todos os usos de `innerHTML` recebem texto fixo da app (ícones, traduções, contagens). O texto do utilizador (nomes, formas, rótulos, ficheiros importados) entra só por `textContent`, `value` ou é desenhado no canvas. Sem `eval`, `new Function`, `document.write`, `postMessage` nem `window.open` |
| **Exportações** | O SVG escapa o texto (`svgEsc`) e não leva scripts. O Mermaid passa a codificar `<` e `>` (`#lt;`, `#gt;`) e as aspas, para que um rótulo não seja lido como HTML por um renderizador permissivo |
| **Ligação de partilha `#d=…`** | Dados não confiáveis. **Corrigido:** limite de tamanho descomprimido (8 MB) contra "bombas de compressão"; tamanho máximo do fragmento; validação campo a campo (`sanitizeNodes`, `sanitizeEdges`): só tipos de forma conhecidos, números finitos, textos limitados, enumerações válidas, setas só entre formas existentes, ids como `__proto__` descartados. Testado com uma bomba de 200 MB (rejeitada em segundos) e com um documento malicioso (sanitizado, sem poluição de protótipos) |
| **Importar JSON (cópias de segurança)** | **Corrigido:** passava os dados sem validar, o que permitia um ficheiro estragado "envenenar" o armazenamento local. Passa pela mesma validação |
| **Importar draw.io e Visio** | O XML é lido com `DOMParser`, que não resolve entidades externas. A descompressão tem agora um limite (64 MB) |
| **Ligações curtas `#s=ID`** | Conteúdo guardado no servidor por qualquer pessoa, sem conta. Mitigações: desligadas por defeito, payload só aceite se descomprimir (8 MB) para JSON com `nodes[]`, limites de tamanho/contagem/volume, 20 criações/hora por IP, expiração aos 90 dias, ID aleatório de 6 caracteres (não é segredo: quem o adivinhar vê o diagrama, por isso não usar com dados confidenciais). O conteúdo nunca é executado nem servido como HTML; é revalidado no editor com `unpackDoc` |
| **Terceiros** | **`roadmaps.monco.io`** (script `embed.js` na landing, mesma origem: corre com os mesmos poderes da página, incluindo o `localStorage` do editor. Mitigação: só é carregado quando o visitante chega perto da secção Roadmap; o editor `/app/` não o carrega. Fecho completo: `<iframe>` com altura por `postMessage`, que exige uma rota `/embed/<id>` no roadmaps). Os tipos de letra (Inter, JetBrains Mono, IBM Plex) são servidos de `assets/fonts/`, sem pedidos à Google. Sem analytics e sem bibliotecas npm no editor. A ferramenta de gravação dos GIFs usa bibliotecas externas só na máquina de quem grava |
| **Política de segurança (CSP)** | **Acrescentada** em `<meta>` na app e na landing: sem origens externas, `connect-src 'self'` (mesmo que algo corresse, não conseguia enviar dados para fora), sem `object`, sem `base`, sem formulários |
| **Pré-visualização de PNG/SVG** | **Corrigido (não era uma falha de segurança):** usava endereços `blob:`, que a política do Railway bloqueia. Passa a usar `data:` |

## O que ainda fica por fazer

1. **Clickjacking:** a app pode ser incorporada por qualquer site (não há `frame-ancestors`; isso só se define com um cabeçalho HTTP, não com `<meta>`). Sem contas, o impacto é baixo; **tem de ser fechado antes de haver login** (cabeçalho `Content-Security-Policy: frame-ancestors 'self'` e `X-Frame-Options` no servidor). A landing e a demo usam `iframe` do próprio domínio, que continua a ser permitido.
2. ~~Tipos de letra do Google~~ **Feito (2026-10-13):** o IBM Plex é servido localmente (subconjuntos latin e latin-ext, cerca de 500 KB no total, mas só se descarrega o que a página usa). A política de segurança deixou de permitir a Google.
3. ~~`'unsafe-inline'` no script~~ **Feito (2026-12-10):** o servidor envia a cada página HTML uma CSP feita a partir do seu próprio conteúdo (`server/csp.js`): cada bloco `<script>` inline só corre pelo seu SHA-256 (calculado com fins de linha LF, como faz o browser), com `script-src-attr 'none'`. No editor e nos guias os estilos também vão por hash, com `style-src-attr 'none'`; a landing mantém `'unsafe-inline'` só nos estilos, porque o embed do Roadmaps (terceiro) injeta os seus. A `<meta>` CSP das páginas continua com `'unsafe-inline'` para alojamento estático; com as duas, vale a mais restrita. Os testes (`npm test`) falham se uma página voltar a ter handlers `on…=`, atributos `style=`, `eval` ou recursos externos.
4. ~~`window.__diagramico`~~ **Feito (2026-12-10):** o ponteiro de teste só existe com `?debug=1` em `localhost`; a edição offline nunca o expõe.
5. **Dados em claro no browser:** o `localStorage` não está cifrado, como em qualquer app deste tipo. Quem tem acesso à máquina ou a uma extensão com permissões de leitura vê os diagramas.
6. **Domínio:** se o serviço do Railway for apagado e o CNAME `diagramico.monco.io` ficar a apontar para lá, alguém pode reclamar o endereço (*subdomain takeover*). Remover o registo DNS ao desativar o serviço.

## Edição offline (um só ficheiro HTML)

`npm run build:offline` gera `dist/diagramico-offline.html` (e o SHA-256 em `dist/diagramico-offline.html.sha256.txt`) para computadores com políticas rígidas: abre-se do disco (`file://`), sem servidor nem instalação.

- **Sem rede:** CSP `default-src 'none'`, `connect-src 'none'`, sem frames, workers nem formulários; um script de guarda corre primeiro e desliga `fetch`, XHR, WebSocket, EventSource, `sendBeacon`, WebRTC (que a CSP não cobre), workers e `window.open`; o código do servidor (saúde, contagens, ligações curtas) é retirado na compilação.
- **Sem `'unsafe-inline'` nem `'unsafe-eval'`:** cada bloco `<script>` e `<style>` só corre pelo seu SHA-256; `script-src-attr` e `style-src-attr` são `'none'`. Por isso o editor não usa atributos `style="…"` nem `on…="…"` (usar classes e `el.style.x`, que a CSP permite).
- A compilação falha se ficar alguma referência externa, `fetch(`, `eval`, handler inline ou `style=` inline. Cada alteração vem marcada `[OFFLINE BUILD]` no ficheiro, com notas para quem revê no topo.
- **Transferência no site:** a landing (secção *Edição offline*) oferece `/download/diagramico-offline.html` e mostra o seu SHA-256 (`/download/diagramico-offline.html.sha256.txt`). O servidor gera o ficheiro a partir do código publicado com a mesma função (`buildOffline`), por isso é byte a byte igual ao de `npm run build:offline` no mesmo commit: qualquer pessoa pode gerá-lo e comparar. É servido como anexo (`Content-Disposition: attachment`, `CSP: sandbox`), nunca aberto na origem do site.
- Os diagramas ficam no `localStorage` do browser, em claro. No Edge e no Chrome todos os ficheiros `file://` partilham o mesmo armazenamento: não abrir HTML local de origem desconhecida no mesmo browser.

## Para as Equipas (Fase 1 a 3 do roadmap)

Quando houver contas, salas e comentários passam a existir riscos novos: autorização por papel feita **no servidor**, ligações de colaboração com tokens longos e revogáveis, validação de cada operação recebida por WebSocket (reutilizar `sanitizeNodes`/`sanitizeEdges`), limite de tamanho e de ritmo por sala, cabeçalhos de segurança (`frame-ancestors`, HSTS), CORS restrito, verificação do token Google no servidor, e cópias de segurança. O texto dos comentários continua a ser mostrado só com `textContent`.

## Como comunicar uma falha

Abrir um *Security Advisory* privado no repositório do GitHub, ou contactar o autor diretamente, em vez de um *issue* público.
