// Run from the repository root with Node.js. All remote services are mocked.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const store = new Map([['CFG_LINE_CHANNEL_ACCESS_TOKEN','mock'],['CFG_LINE_USER_ID','mock']]);
const props = { getProperty: key => store.get(key), setProperty(key,v) {
  assert(Buffer.byteLength(v) <= 7500);
  store.set(key,v);
}};
let locked = false, status = 429, requests = [];
const now = Date.parse('2026-12-15T00:05:00Z');
const gas = vm.createContext({
  Date: class extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  },
  PropertiesService: {getScriptProperties: () => props},
  LockService: {getScriptLock: () => ({
    tryLock() { if (locked) return false; return locked = true; },
    releaseLock() { locked = false; }
  })},
  Utilities: {
    newBlob: text => ({getBytes: () => Buffer.from(text)}),
    formatDate(d,tz,fmt) {
      assert.equal(tz,'Asia/Taipei');
      const s = new Date(+d + 28800000).toISOString();
      return fmt === 'H' ? s.slice(11,13) : fmt === 'HH:mm' ? s.slice(11,16) : s.slice(0,10);
    }
  },
  Logger: {log() {}},
  UrlFetchApp: {fetch(url,opts) {
    requests.push(JSON.parse(opts.payload));
    return {getResponseCode: () => status};
  }},
  ContentService: {MimeType:{JSON:'json'},createTextOutput: s => ({setMimeType: () => JSON.parse(s)})}
});
vm.runInContext(fs.readFileSync('gas/Code.gs','utf8'),gas);
const sent = 'COOL_LAST_MORNING_PUSH_DATE';
assert.throws(() => gas.sendDailyMorningBriefing());
assert(!store.has(sent) && !locked);
status = 200;
gas.sendDailyMorningBriefing();
gas.sendDailyMorningBriefing();
assert.equal(store.get(sent),'2026-12-15');
assert.equal(requests.length,2);
store.delete(sent);
const payload = {sync_source:'canvas_api',sync_secret:'mock',check_morning:true,tasks:[
  {id:'t',title:'test',dueMs:now+500000,category:'exam'}
]};
locked = true;
assert.equal(gas.doPost({postData:{contents:JSON.stringify(payload)}}).morning_busy,true);
assert.equal(requests.length,2);
locked = false;
for (let i=0;i<2;i++) {
  const response = gas.doPost({postData:{contents:JSON.stringify(payload)}});
  assert.equal(response.last_morning_date,'2026-12-15');
}
assert.equal(requests.length,3);
assert.match(requests[2].messages[0].text,/test/);
const huge = '中文字😀'.repeat(1000);
const grades = [0,-604800000,-604800001,1,null].map((dt,i) => ({
  id:'g'+i,gradedMs:dt===null?null:now+dt,score:0,course:' ',title:null,grade:' ',
  stats:{mean:null,median:'',min:0,max:100,lower_q:25,upper_q:75}
}));
gas.saveGrades_(grades);
assert.equal(gas.loadGrades_().length,2);
assert.throws(()=>gas.setCheckedProperty_(props,'tooLarge',huge));
const noisy = Array.from({length:30},(_,i)=>({...grades[0],id:huge+i,course:huge,title:huge,
    detail:huge,type:' ',url:'https://example.org/'+huge,dueMs:now+500000,category:'exam'}));
gas.saveTasks_(noisy);
gas.saveGrades_(noisy);
gas.saveNotifiedIds_(new Set([huge]));
function check(node) {
  assert(node != null);
  if (typeof node === 'string') assert(node.trim().length);
  if (typeof node !== 'object') return;
  if (node.type === 'bubble') assert(gas.byteSize_(node)<=29000);
  if (node.type === 'carousel') assert(gas.byteSize_(node)<=49000);
  if (node.type === 'postback') assert(node.data.length <= 300);
  if (node.type === 'uri') assert(node.uri.length<=1000);
  if (node.altText) assert(node.altText.length<=400);
  Object.values(node).forEach(check);
}
for (const list of [[],grades,noisy]) {
  const g = list[0] || {score:' ',grade:' '};
  for (const msg of [
    gas.buildGradesListFlex_(list), gas.buildGradeBlindFlex_(g), gas.buildGradeRevealFlex_(g),
    gas.buildGradesRevealAllFlex_(list), gas.buildAlertFlexMessage_(list,huge),
    gas.buildDashboardCarousel_(list),gas.buildPickCategoryFlex_(huge)
  ]) {
    const prepared = gas.prepareLineMessage_(msg);
    assert.equal(prepared.type,'flex');
    check(JSON.parse(JSON.stringify(prepared)));
  }
}
assert.equal(gas.prepareLineMessage_({type:'text',text:huge}).text.length<=5000,true);
const notice = '主題：明日測驗取消 同學好。您可以透過直接回覆此郵件';
assert.match(gas.summarizeWithGemini_('測驗',notice),/未設定 Gemini.*測驗取消/);
store.set('CFG_GEMINI_API_KEY','mock');
status = 429;
assert.match(gas.summarizeWithGemini_('測驗',notice),/HTTP 429/);
gas.UrlFetchApp.fetch = (url,opts) => {
  assert(!url.includes('mock'));
  assert.equal(opts.headers['x-goog-api-key'],'mock');
  return {getResponseCode:()=>200,getContentText:()=>JSON.stringify({
    candidates:[{content:{parts:[{thought:true,text:'skip'},{text:'明日'},{text:'測驗取消'}]}}]
  })};
};
assert.equal(gas.summarizeWithGemini_('測驗',notice),'🤖 明日測驗取消');
console.log('GAS OK');
assert(gas.isCancelledNotice_('課程通知','主題：12/15 術科考試取消 同學好'));
assert(!gas.isCancelledNotice_('考試不取消','12/15 如期進行'));
assert(!gas.isCancelledNotice_('作業公告','12/15 截止。取消訂閱'));
