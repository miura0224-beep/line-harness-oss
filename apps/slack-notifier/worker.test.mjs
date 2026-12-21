import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import worker,{chatMessage,chatBody,verifySignature,deliver,reconcile,flush,messagePayload,topicPath} from './worker.mjs';
const accepted=()=>Response.json({name:'spaces/TEST/messages/1'});
const envConfig={LINE_ACCOUNT_ID:'bridge',ACCOUNT_LABEL:'塾生LINE',CHAT_URL:'https://example.com/chats',HARNESS_WEBHOOK_SECRET:'test-secret',GOOGLE_CHAT_WEBHOOK_URL:'https://chat.googleapis.com/v1/spaces/TEST/messages?key=k&token=t'};
function db(){
 const sql=new DatabaseSync(':memory:');
 sql.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
 sql.exec('CREATE TABLE friends(id TEXT PRIMARY KEY,display_name TEXT,line_account_id TEXT); CREATE TABLE messages_log(id TEXT PRIMARY KEY,friend_id TEXT,direction TEXT,message_type TEXT,content TEXT,created_at TEXT,line_account_id TEXT);');
 return {sql,prepare(q){let args=[];return {bind(...a){args=a;return this},async first(){return sql.prepare(q).get(...args)||null},async run(){return {meta:sql.prepare(q).run(...args)}},async all(){return {results:sql.prepare(q).all(...args)}}}}};
}
const payload={event:'message_received',timestamp:'2026-09-16T21:00:00+09:00',data:{friendId:'f1',eventData:{text:'テスト <users/all>'}}};
async function signed(p){
 const raw=JSON.stringify(p),key=await crypto.subtle.importKey('raw',new TextEncoder().encode('test-secret'),{name:'HMAC',hash:'SHA-256'},false,['sign']);
 const sig=Buffer.from(await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(raw))).toString('hex');
 return new Request('https://test/notify',{method:'POST',headers:{'x-webhook-signature':sig},body:raw});
}
test('sender, Japanese time, no mentions from user text, direct reply link, long messages',()=>{
 const m=chatMessage(payload,{display_name:'みうらゆうき <users/all>'},envConfig);
 assert.deepEqual(Object.keys(m),['text']);
 assert.match(m.text,/送信者：みうらゆうき/);
 assert.match(m.text,/21:00:00/);
 assert.match(m.text,/塾生LINEに新着メッセージ/);
 assert.ok(!m.text.includes('<users/all>'));
 assert.equal(m.text.match(/</g).length,1);
 assert.match(m.text,/<https:\/\/example\.com\/chats\?friend=f1\|個別チャットで返信する>$/);
 const long=chatMessage({...payload,data:{...payload.data,eventData:{text:'あ'.repeat(12000)}}},{},envConfig);
 assert.ok(long.text.length<=4000);
 assert.match(long.text,/続きは個別チャットで確認できます/);
});
test('invalid signature rejected before database access',async()=>{
 const r=await worker.fetch(new Request('https://test/notify',{method:'POST',body:'{}'}),envConfig);
 assert.equal(r.status,401);
 assert.equal(await verifySignature('{}','0'.repeat(64),'test-secret'),false);
});
test('other account cannot be forwarded',async()=>{
 const DB=db();DB.sql.exec("INSERT INTO friends VALUES('f1','テスト','other')");
 const r=await worker.fetch(await signed(payload),{...envConfig,DB});
 assert.deepEqual(await r.json(),{skipped:'other-account'});
 assert.equal(DB.sql.prepare('SELECT count(*) AS n FROM bridge_slack_deliveries').get().n,0);
});
test('database reconciliation recovers all message types, isolates accounts and never resends',async()=>{
 const DB=db();
 DB.sql.exec("INSERT INTO friends VALUES('f1','みうらゆうき','bridge'),('f2','他アカウント','other')");
 const insert=DB.sql.prepare('INSERT INTO messages_log VALUES(?,?,?,?,?,?,?)');
 insert.run('text1','f1','incoming','text','問い合わせ','2026-09-16T21:00:00+09:00',null);
 insert.run('image1','f1','incoming','image','{}','2026-09-16T21:01:00+09:00',null);
 insert.run('file1','f1','incoming','file','[ファイル: 答案.pdf]','2026-09-16T21:02:00+09:00','bridge');
 insert.run('other','f2','incoming','text','混ぜない','2026-09-16T21:00:00+09:00','other');
 insert.run('wrong','f1','incoming','text','明示的に別アカウント','2026-09-16T21:00:00+09:00','other');
 insert.run('out','f1','outgoing','text','返信','2026-09-16T21:00:00+09:00','bridge');
 const env={...envConfig,DB,BACKFILL_BEFORE:'2026-09-21T00:00:00+09:00'};
 assert.equal(await reconcile(env),3);
 assert.equal(await reconcile(env),0);
 let cards=[];
 assert.equal(await flush(env,async(_u,opt)=>{cards.push(JSON.parse(opt.body));return accepted()},async()=>{}),3);
 assert.equal(cards.length,3);
 assert.match(cards[0].text,/問い合わせ/);
 assert.match(cards[1].text,/画像/);
 assert.match(cards[2].text,/答案.pdf/);
 assert.match(cards[0].text,/過去の未通知分/);
 assert.equal(await reconcile(env),0);
 const hints=[payload,{...payload,timestamp:'2026-09-21T00:00:00+09:00'}];
 for(const hint of hints) assert.deepEqual(await (await worker.fetch(await signed(hint),env)).json(),{queued:0});
 assert.equal(await flush(env,async()=>{throw Error('duplicate')},async()=>{}),0);
 assert.equal(DB.sql.prepare('SELECT count(*) n FROM bridge_slack_deliveries WHERE payload IS NOT NULL').get().n,0);
 // A new message is found even if no outgoing webhook fired.
 insert.run('late','f1','incoming','sticker','{}','2026-09-21T22:00:00+09:00','bridge');
 assert.equal(await reconcile(env),1);
 assert.equal(messagePayload({content:'{}',message_type:'sticker',created_at:'2026-09-21T22:00:00+09:00'},env).backfill,false);
});
test('legacy JST timestamps are not interpreted as UTC',()=>{
 const card=chatMessage({...payload,timestamp:'2026-09-16T21:00:00'},{},envConfig);
 assert.match(card.text,/21:00:00/);
});
test('Google Chat failure remains queued, retry succeeds and suppresses another delivery',async()=>{
 const DB=db();DB.sql.exec("INSERT INTO bridge_slack_deliveries(event_key,payload,updated_at) VALUES('k','{\"text\":\"x\"}',0)");
 const env={...envConfig,DB};
 assert.deepEqual(await deliver(env,'k',async()=>new Response('error',{status:429})),{queued:true});
 assert.equal(DB.sql.prepare("SELECT status FROM bridge_slack_deliveries").get().status,'pending');
 DB.sql.exec('UPDATE bridge_slack_deliveries SET next_attempt=0');
 // A bare "ok" (Slack's reply) is not a Google Chat acceptance.
 assert.deepEqual(await deliver(env,'k',async()=>new Response('ok')),{queued:true});
 DB.sql.exec('UPDATE bridge_slack_deliveries SET next_attempt=0');
 assert.deepEqual(await deliver(env,'k',accepted),{sent:true});
 assert.deepEqual(await deliver(env,'k',async()=>{throw Error('should not send')}),{skipped:'already-claimed'});
});
test('only a Google Chat space webhook is accepted as destination',async()=>{
 for(const url of ['https://hooks.slack.com/services/test','http://chat.googleapis.com/v1/spaces/T/messages','https://chat.googleapis.com.evil.example/v1/spaces/T/messages','https://chat.googleapis.com/v1/other',undefined]){
  const DB=db();DB.sql.exec("INSERT INTO bridge_slack_deliveries(event_key,payload,updated_at) VALUES('k','{\"text\":\"x\"}',0)");
  let called=false;
  assert.deepEqual(await deliver({...envConfig,GOOGLE_CHAT_WEBHOOK_URL:url,DB},'k',async()=>{called=true;return accepted()}),{queued:true});
  assert.equal(called,false);
 }
});
test('a Slack card queued before the move is sent as the same content in text',()=>{
 const old=JSON.stringify({username:'x',text:'y',blocks:[
  {type:'header',text:{type:'plain_text',text:'📩 塾生LINEに新着メッセージ'}},
  {type:'section',text:{type:'plain_text',text:'送信者：テスト <users/all>\n受信日時：2026/9/16 21:00:00'}},
  {type:'section',text:{type:'plain_text',text:'本文です'}},
  {type:'context',elements:[{type:'plain_text',text:'通知復旧に伴う過去の未通知分です。'}]},
  {type:'actions',elements:[{type:'button',url:'https://example.com/chats?friend=f1'}]}]});
 const body=JSON.parse(chatBody(old));
 assert.deepEqual(Object.keys(body),['text']);
 assert.match(body.text,/\*塾生LINEに新着メッセージ\*/);
 assert.match(body.text,/本文です/);
 assert.match(body.text,/過去の未通知分/);
 assert.ok(!body.text.includes('<users/all>'));
 assert.match(body.text,/<https:\/\/example\.com\/chats\?friend=f1\|個別チャットで返信する>$/);
 assert.equal(chatBody('{"text":"x"}'),'{"text":"x"}');
});
test('a second account uses its own outbox, skips text, and starts from START_AFTER',async()=>{
 const DB=db();
 DB.sql.exec("INSERT INTO friends VALUES('f1','みうらゆうき','official')");
 const insert=DB.sql.prepare('INSERT INTO messages_log VALUES(?,?,?,?,?,?,?)');
 insert.run('old-image','f1','incoming','image','{}','2026-11-17T20:00:00.000+09:00','official');
 insert.run('new-text','f1','incoming','text','文章は別経路','2026-11-17T22:00:00.000+09:00','official');
 insert.run('new-image','f1','incoming','image','{}','2026-11-17T22:01:00.000+09:00','official');
 insert.run('new-file','f1','incoming','file','{"fileName":"成績表.pdf"}','2026-11-17T22:02:00.000',null);
 const env={...envConfig,DB,LINE_ACCOUNT_ID:'official',ACCOUNT_LABEL:'公式LINE',OUTBOX_TABLE:'bridge_official_deliveries',ONLY_NON_TEXT:'1',START_AFTER:'2026-11-17T21:00:00'};
 assert.equal(await reconcile(env),2);
 const sent=[];
 assert.equal(await flush(env,async(_u,opt)=>{sent.push(JSON.parse(opt.body).text);return accepted()},async()=>{}),2);
 assert.match(sent[0],/公式LINEに新着メッセージ/);assert.match(sent[0],/画像/);assert.match(sent[1],/成績表.pdf/);
 assert.equal(await reconcile(env),0);
 assert.equal(DB.sql.prepare('SELECT count(*) n FROM bridge_official_deliveries').get().n,2);
 assert.equal(DB.sql.prepare('SELECT count(*) n FROM bridge_slack_deliveries').get().n,0);
 await assert.rejects(reconcile({...env,OUTBOX_TABLE:'x; DROP TABLE friends'}),/Invalid outbox table/);
});

function summaryDb(){
 const DB=db();DB.sql.exec("ALTER TABLE messages_log ADD COLUMN source TEXT; INSERT INTO friends VALUES('f1','保護者A','bridge'),('f2','保護者B','bridge')");
 DB.batch=async list=>{DB.sql.exec('BEGIN');try{for(const x of list) await x.run();DB.sql.exec('COMMIT');}catch(e){DB.sql.exec('ROLLBACK');throw e;}};
 let n=0;
 const add=(time,content,source='user',friend='f1',type='text')=>DB.sql.prepare('INSERT INTO messages_log VALUES(?,?,?,?,?,?,?,?)').run('m'+(++n),friend,'incoming',type,content,'2026-12-21T'+time+'.000+09:00','bridge',source);
 const env={...envConfig,DB,SUMMARY:'1'},run=time=>reconcile(env,Date.parse('2026-12-21T'+time+'+09:00'));
 const posts=async()=>{const out=[];await flush(env,async(_u,o)=>{out.push(JSON.parse(o.body).text);return accepted()},async()=>{});return out};
 return {DB,add,run,posts};
}
const MENU='事務局に連絡したいことがあります';
test('summary: taps are silent, topic and several messages become one post',async()=>{
 const x=summaryDb();
 x.add('18:00:00',MENU);x.add('18:00:10','【用件】講座の欠席・録画','postback');
 assert.equal(await x.run('18:00:30'),0);
 x.add('18:00:40','【用件】講座：読書と対話','postback');
 x.add('18:01:00','山田太郎です');x.add('18:02:00','明日は欠席します');x.add('18:02:30','{}','user','f1','image');
 assert.equal(await x.run('18:03:00'),0);
 assert.equal(await x.run('18:05:31'),1);
 const [text,...rest]=await x.posts();assert.equal(rest.length,0);
 assert.match(text,/用件：講座の欠席・録画 → 講座：読書と対話\n\n山田太郎です\n\n明日は欠席します\n\n\[画像\]/);
 assert.equal(await x.run('19:30:00'),0);assert.deepEqual(await x.posts(),[]);
 x.add('19:40:00','ありがとうございました');
 assert.equal(await x.run('19:43:00'),1);
 assert.ok(!(await x.posts())[0].includes('用件：'));
});
test('summary: a message without the menu is still posted, people are never mixed, long writers are not held forever',async()=>{
 const x=summaryDb();
 x.add('18:00:00','Aの質問');x.add('18:00:05','Bの質問','user','f2');
 assert.equal(await x.run('18:04:00'),2);
 const out=await x.posts();assert.equal(out.length,2);
 assert.ok(out.every(t=>/Aの質問/.test(t)!==/Bの質問/.test(t)));
 for(let i=0;i<6;i++) x.add('19:'+String(i*2).padStart(2,'0')+':00','続き'+i);
 assert.equal(await x.run('19:10:30'),1);
});
test('summary: attendance buttons and unfinished taps are not posted',async()=>{
 const x=summaryDb();
 x.add('18:00:00','bs_rsvp:abc:yes','postback');x.add('18:01:00',MENU);x.add('18:01:10','【用件】不具合：生徒のログイン','postback');
 assert.equal(await x.run('20:00:00'),0);assert.deepEqual(await x.posts(),[]);
});
test('summary: leaving without a follow-up is reported once after 30 minutes, with a follow-up it is one normal post',async()=>{
 const x=summaryDb();
 x.add('18:00:00',MENU);x.add('18:00:10','【用件】お支払い・プラン変更・退会','postback');x.add('18:00:20','【用件】手続き：退会・休会','postback');x.add('18:00:30','【用件】退会：手続きへ進む','postback');
 assert.equal(await x.run('18:20:00'),0);
 assert.equal(await x.run('18:31:00'),1);
 assert.match((await x.posts())[0],/手続き：退会・休会 → 退会：手続きへ進む[\s\S]*お声がけ/);
 assert.equal(await x.run('19:31:00'),0);
 x.add('20:00:00',MENU,'user','f2');x.add('20:00:20','【用件】手続き：退会・休会','postback','f2');x.add('20:01:00','山田です。1月末で退会します','user','f2');
 assert.equal(await x.run('20:04:10'),1);
 assert.match((await x.posts())[0],/用件：手続き：退会・休会\n\n山田です/);
 assert.equal(await x.run('21:00:00'),0);
});
