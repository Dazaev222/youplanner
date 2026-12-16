import {test} from 'node:test';
import assert from 'node:assert/strict';
const d=await import('../js/harness/diary-ui/dialogs.js').catch(()=>({}));
test('черновики: часы >23, ноль, пробелы, причина без триггера',()=>{
 assert.equal(typeof d.normalizeDuration,'function');
 assert.equal(d.normalizeDuration('0'),'00:00');
 assert.equal(d.normalizeDuration('125:59'),'125:59');
 assert.equal(d.normalizeDuration('12:60'),null);
 assert.equal(d.validRelapse({reason:'   '}),false);
 assert.equal(d.validRelapse({reason:'Причина'}),true);
 assert.equal(d.validRelapse({triggerId:'t'}),true);
});
test('время нормализуется к HH:MM: 2:30 → 02:30, часы >23 сохраняются',()=>{
 assert.equal(d.normalizeDuration('2:30'),'02:30');
 assert.equal(d.normalizeDuration(' 2:30 '),'02:30');
 assert.equal(d.normalizeDuration('0:00'),'00:00');
 assert.equal(d.normalizeDuration('125:59'),'125:59');
 assert.equal(d.normalizeDuration('2:60'),null);
 assert.equal(d.normalizeDuration('2:5'),null);
});
test('ровно три быстрые позиции в стабильном порядке',()=>{
 assert.equal(typeof d.quickTriggers,'function');
 assert.deepEqual(d.quickTriggers({}).map(x=>x?.triggerId),[undefined,undefined,undefined]);
 assert.deepEqual(d.quickTriggers({b:{triggerId:'b',createdAtMs:2},a:{triggerId:'a',createdAtMs:1},d:{triggerId:'d',createdAtMs:4},c:{triggerId:'c',createdAtMs:3}}).map(x=>x.triggerId),['a','b','c']);
});

class FakeEl {
 constructor(tag){this.tagName=tag.toLowerCase();this.children=[];this.parent=null;this.attrs=new Map();this.dataset={};this.listeners=new Map();this.textContent='';this.value='';this.hidden=false;this.className='';this.open=false;}
 append(...nodes){for(const n of nodes){if(n.parent)n.parent.children=n.parent.children.filter(x=>x!==n);n.parent=this;this.children.push(n);}}
 setAttribute(k,v){this.attrs.set(k,String(v));}
 getAttribute(k){return this.attrs.has(k)?this.attrs.get(k):null;}
 addEventListener(t,fn){if(!this.listeners.has(t))this.listeners.set(t,[]);this.listeners.get(t).push(fn);}
 dispatch(t,event={}){for(const fn of this.listeners.get(t)||[])fn(event);}
 focus(){globalThis.document.activeElement=this;}
 remove(){if(this.parent){this.parent.children=this.parent.children.filter(x=>x!==this);this.parent=null;}}
 showModal(){this.open=true;globalThis.document.openModals++;globalThis.document.inert=true;}
 close(){if(this.open){this.open=false;globalThis.document.openModals--;globalThis.document.inert=globalThis.document.openModals>0;}}
}
function makeDoc(){
 const body=new FakeEl('body');
 const doc={body,activeElement:body,openModals:0,inert:false,createElement:(tag)=>new FakeEl(tag)};
 body.focus=()=>{doc.activeElement=body;};
 return doc;
}
function findAll(node,pred,out=[]){if(pred(node))out.push(node);for(const c of node.children)findAll(c,pred,out);return out;}

test('showInitialization: после ошибки диалог закрывается кнопкой и снимает inert',async()=>{
 const prev=globalThis.document,doc=makeDoc();globalThis.document=doc;
 try {
  const {showInitialization}=await import('../js/harness/diary-ui/dialogs.js');
  let refreshed=0;
  const d=showInitialization({service:{initializeDiary:async()=>({ok:false,error:{code:'ONLINE_REQUIRED'}})},refresh:async()=>{refreshed++;}});
  assert.equal(doc.inert,true);
  d.node.dispatch('cancel',{preventDefault(){}});
  assert.equal(d.node.open,true,'до ошибки диалог обязателен');
  findAll(d.node,n=>n.tagName==='input')[0].value='02:30';
  d.form.dispatch('submit',{preventDefault(){}});
  await new Promise(r=>setTimeout(r,0));
  assert.match(d.error.textContent,/интернет/i);
  const closeBtn=findAll(d.node,n=>n.tagName==='button'&&n.textContent==='Закрыть')[0];
  assert.equal(closeBtn.hidden,false);
  closeBtn.dispatch('click');
  assert.equal(d.node.open,false);
  assert.equal(doc.body.children.includes(d.node),false);
  assert.equal(doc.inert,false);
  assert.equal(refreshed,0);
 } finally {globalThis.document=prev;}
});
test('showInitialization: успех по-прежнему закрывает диалог и обновляет данные',async()=>{
 const prev=globalThis.document,doc=makeDoc();globalThis.document=doc;
 try {
  const {showInitialization}=await import('../js/harness/diary-ui/dialogs.js');
  let refreshed=0;
  const d=showInitialization({service:{initializeDiary:async()=>({ok:true})},refresh:async()=>{refreshed++;}});
  findAll(d.node,n=>n.tagName==='input')[0].value='2:30';
  d.form.dispatch('submit',{preventDefault(){}});
  await new Promise(r=>setTimeout(r,0));
  assert.equal(d.node.open,false);
  assert.equal(doc.body.children.includes(d.node),false);
  assert.equal(doc.inert,false);
  assert.equal(refreshed,1);
 } finally {globalThis.document=prev;}
});
