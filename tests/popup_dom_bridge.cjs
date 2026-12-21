// Test-only adapter for the interaction assertions in popup_browser.py.
// No layout, browser permissions, CSP, native focus trap, or real keyboard input.
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const vm = require('node:vm');
const { JSDOM, VirtualConsole } = require('jsdom');

let dom, w, doc, errors = [];
const wait = ms => new Promise(r => setTimeout(r,ms));
async function boot(root, fixture) {
  dom?.window.close();
  errors = [];
  const html = fs.readFileSync(path.join(root,'popup/popup.html'),'utf8');
  const vc = new VirtualConsole();
  vc.on('jsdomError', e => errors.push(e.message));
  dom = new JSDOM(html,{url:'https://fixture.invalid/popup/popup.html',
    runScripts:'outside-only',pretendToBeVisual:true,virtualConsole:vc}); // no subresource loading
  w=dom.window; doc=w.document;
  const blocked = () => { throw new Error('No network in jsdom fixture'); };
  w.fetch = blocked;
  w.XMLHttpRequest = w.WebSocket = class { constructor() { blocked(); } };
  const dialog = w.HTMLDialogElement?.prototype;
  if (dialog && !dialog.showModal) dialog.showModal = function() { this.setAttribute('open',''); };
  if (dialog && !dialog.close) dialog.close = function() { this.removeAttribute('open'); this.dispatchEvent(new w.Event('close')); };
  const css = doc.createElement('style');
  css.textContent=fs.readFileSync(path.join(root,'popup/popup.css'),'utf8');
  doc.head.append(css);
  const sandbox=dom.getInternalVMContext(), cache = new Map();
  vm.runInContext(fixture,sandbox);
  function local(file) {
    file=path.resolve(file);
    if (!file.startsWith(path.resolve(root)+path.sep)) throw new Error('Module outside the extension');
    if (!cache.has(file)) cache.set(file,new vm.SourceTextModule(fs.readFileSync(file,'utf8'),{context:sandbox,identifier:file}));
    return cache.get(file);
  }
  const script=doc.querySelector('script[src][type=module]');
  const mod=local(path.join(root,'popup',script.getAttribute('src')));
  await mod.link((s,p) => {
    if (!s.startsWith('./') && !s.startsWith('../')) throw new Error('Only local module imports supported');
    return local(path.resolve(path.dirname(p.identifier),s));
  });
  await mod.evaluate();
}
function visible(el) {
  for (let n=el;n;n=n.parentElement) if (n.hidden || (n.tagName==='DIALOG'&&!n.open) ||
      w.getComputedStyle(n).display==='none') return false;
  return !!el;
}
function select(steps) {
  let items=[doc];
  for (const s of steps) {
    if (s.css) items=items.flatMap(el=>Array.from(el.querySelectorAll(s.css)));
    else {
      const selector={link:'a[href]',button:'button'}[s.role];
      if (!selector) throw new Error('Unsupported test role: '+s.role);
      items=items.flatMap(el=>Array.from(el.querySelectorAll(selector))).filter(el=>{
        const name=(el.getAttribute('aria-label') || el.textContent).replace(/\s+/g,' ').trim();
        return visible(el) && (s.exact ? name === s.name : name.includes(s.name));
      });
    }
  }
  return items;
}
async function run(op) {
  if (op.do==='boot') return boot(op.root,op.fixture);
  if (op.do==='errors') return errors;
  if (op.do==='dispose') { dom?.window.close(); dom=w=doc=null; return; }
  const evaluate=(src,...args)=>{
    const f=w.eval('('+src+')');
    return typeof f==='function' ? f(...args) : f;
  };
  if (op.do==='wait') {
    const end=Date.now()+2000;
    while (!await evaluate(op.src,op.arg)) {
      if (Date.now() >= end) throw new Error('Waiting for '+op.src);
      await wait(10);
    }
    return;
  }
  if (!op.steps && op.do==='evaluate') return evaluate(op.src,op.arg);
  const result=op.steps ? select(op.steps) : [doc.activeElement];
  const el=result[0];
  if (op.do==='count') return result.length;
  if (!el || result.length!==1) throw new Error('Expected exactly one DOM element: '+JSON.stringify(op.steps));
  switch (op.do) {
    case 'evaluate': return evaluate(op.src,el);
    case 'text_content': return el.textContent;
    case 'get_attribute': return el.getAttribute(op.arg);
    case 'is_visible': return visible(el);
    case 'is_enabled': return !el.disabled;
    case 'is_disabled': return !!el.disabled;
    case 'focus': el.focus(); return;
    case 'click':
      if (!visible(el) || el.disabled || (doc.querySelector('dialog[open]') && !el.closest('dialog'))) {
        throw new Error('Cannot click hidden/disabled/obscured element: '+JSON.stringify(op.steps));
      }
      el.focus(); el.click(); return;
    case 'fill':
      el.value=op.arg; el.dispatchEvent(new w.Event('input',{bubbles:true})); return;
    case 'press': {
      el.focus(); const key=op.arg;
      const use = el.dispatchEvent(new w.KeyboardEvent('keydown',{key,bubbles:true,cancelable:true}));
      if (use && key==='Enter' && el.tagName==='BUTTON') el.click();
      if (use && key==='Escape') {
        const sheet=doc.querySelector('dialog[open]');
        if (sheet?.dispatchEvent(new w.Event('cancel',{cancelable:true}))) sheet.close();
      }
      return;
    }
    default: throw new Error('Unsupported DOM test operation: '+op.do);
  }
}
(async()=>{
  for await (const line of readline.createInterface({input:process.stdin,terminal:false})) {
    try { const value=await run(JSON.parse(line)); process.stdout.write(JSON.stringify({ok:true,value})+'\n'); }
    catch(e) { process.stdout.write(JSON.stringify({ok:false,error:String(e.stack||e)})+'\n'); }
  }
  dom?.window.close();
})();
