const fs = require('node:fs'), vm=require('node:vm'), assert=require('node:assert/strict');
const html=fs.readFileSync(process.argv[2] || 'COOL-LINE_一鍵安裝精靈.html','utf8').replace(/\r\n/g,'\n');
const scripts=[...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)];
const json=scripts.find(s=>s[1].includes('repo-files-data'))[2];
const src=scripts.at(-1)[2];
const calls=[];
const ctx=vm.createContext({TextEncoder,crypto,document:{getElementById:()=>({textContent:json})},btoa,encodeURIComponent,unescape});
for (const s of scripts) if (!s[1].includes('application/json')) new vm.Script(s[2]);
vm.runInContext(src,ctx);
ctx.ghFetch = async (token,path,opts={})=>{
  calls.push([path,opts]);
  return {ok:true,status:200,data:{object:{sha:'a'},tree:{sha:'b'},sha:'c',key:'k'}};
};
(async()=>{
  await ctx.pushRepoFilesToGitHub('mock','test','cool-line','main','test',()=>{});
  assert(!calls.some(([path])=>path.includes('/secrets')));
  const tree=JSON.parse(calls.find(([path])=>path.endsWith('/trees'))[1].body).tree;
  assert.equal(tree.length,Object.keys(JSON.parse(json)).length);
  assert(!tree.some(f=>f.path==='.env'||f.path.includes('personal')));
  await assert.rejects(()=>ctx.uploadSecretsList('mock','test',[['NTU_PASSWORD','mock']]),/Secret/);
  assert(!calls.some(([path,opts])=>path.includes('/secrets')&&opts.method==='PUT'));
  await assert.rejects(()=>ctx.pushRepoFilesToGitHub('mock','test','../bad','main','test',()=>{}));
  const altered=vm.createContext({TextEncoder,crypto,document:{getElementById:()=>({textContent:JSON.stringify({...JSON.parse(json),'gas/Code.gs':'changed'})})}});
  vm.runInContext(src,altered);
  await assert.rejects(()=>altered.verifyPackage());
  console.log('wizard OK');
})();
