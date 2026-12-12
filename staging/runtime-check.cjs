const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {Miniflare,convertV4MiniflareOptions}=require('miniflare');
const {build}=require('esbuild');
const {unstable_splitSqlQuery:splitSql}=require('wrangler');
const root=path.resolve(__dirname,'..');
const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json'}});
(async()=>{
  const artifact=await build({entryPoints:[path.join(root,'worker.js')],bundle:true,write:false,format:'esm',platform:'browser',external:['cloudflare:*'],target:'es2022'});
  const fixtureToken=crypto.randomUUID();
  const fixtureKey=crypto.randomBytes(32).toString('base64');
  const calls=[];
  const menuCalls=[];
  let waitingForMenu;
  const menuDelivered=new Promise(resolve=>{waitingForMenu=resolve;});
  let phase='telegram-menu';
  let timeout;
  const mf=new Miniflare(convertV4MiniflareOptions({workers:[{name:"isolated-seiton",modules:true,script:artifact.outputFiles[0].text,compatibilityDate:'2026-11-03',
    d1Databases:{DB:'isolated-orders'}, durableObjects:{ORDER_COORDINATOR:{className:'OrderCoordinator',useSQLite:true}},
    bindings:{MUTATION_DEVICE_TOKEN:fixtureToken,TELEGRAM_TOKEN:'only-synthetic-unusable',TELEGRAM_WEBHOOK_SECRET:'only-synthetic-ticket',MUSE_STOCK_ENCRYPTION_KEY:fixtureKey,PUBLIC_BASE_URL:'https://fixture.invalid'},
    outboundService: async request=>{
      const url=new URL(request.url);
      if(url.protocol!=='https:' || url.hostname!=='api.telegram.org'){calls.push('blocked-network');return json({ok:false},502);}
      assert.equal(request.method,'POST');
      if(phase==='telegram-menu'){
        const body=await request.json();
        menuCalls.push({method:url.pathname.split('/').at(-1), body});
        waitingForMenu();
        return json({ok:true,result:{message_id:1}});
      }
      calls.push('telegram-mock');
      if(calls.filter(x=>x==='telegram-mock').length<=2)return json({ok:false,error_code:400,description:'synthetic receipt failure'},400);
      return json({ok:true,result:{message_id:1}});
    }
  }]}));
  try{
    const db=await mf.getD1Database('DB');
    for(const name of fs.readdirSync(path.join(root,'migrations')).filter(x=>/^00\d+.*\.sql$/.test(x)).sort()){
      const sql=splitSql(fs.readFileSync(path.join(root,'migrations',name),'utf8'));
      if(sql.length)await db.batch(sql.map(s=>db.prepare(s)));
    }
    await db.prepare("INSERT INTO app_meta(key,value) VALUES ('transaction_store_state','READY') ON CONFLICT(key) DO UPDATE SET value='READY'").run();
    assert.equal((await (await mf.dispatchFetch('http://staging.local/health')).json()).transaction_store,'READY');
    const menu=await mf.dispatchFetch('http://staging.local/telegram',{
      method:'POST',headers:{'Content-Type':'application/json','X-Telegram-Bot-Api-Secret-Token':'only-synthetic-ticket'},
      body:JSON.stringify({update_id:1001,message:{message_id:1001,date:Math.floor(Date.now()/1000),
        from:{id:999999998,first_name:'Synthetic'},chat:{id:999999998,type:'private'},text:'/help'}})
    });
    assert.equal(menu.status,200);
    assert.equal((await menu.json()).ok,true);
    await Promise.race([menuDelivered,new Promise((_,reject)=>{
      timeout=setTimeout(()=>reject(new Error('No mocked Telegram response for /help')),10000);
    })]);
    assert.ok(['sendMessage','sendPhoto'].includes(menuCalls[0]?.method),'Expected a Telegram menu message or photo');
    assert.equal(String(menuCalls[0]?.body?.chat_id),'999999998');
    assert.match(menuCalls[0]?.body?.text??menuCalls[0]?.body?.caption??'',/seiton|menu|katalog/i);
    console.log('TELEGRAM_MENU_PASS: webhook accepted customer /help and sent the menu to mocked Telegram.');
    phase='synthetic-payment';
    const {ingestVaultAccounts}=await import(path.join(root,'src/order-bot/account-vault.mjs'));
    await ingestVaultAccounts({DB:db,MUSE_STOCK_ENCRYPTION_KEY:fixtureKey},{productType:'muse_1b',accounts:[{email:'synthetic@example.invalid',password:'never-a-real-account'}],source:'test-fixture',actor:'test-fixture'});
    const now = new Date(), future=new Date(now.getTime()+900000);
    await db.prepare(`INSERT INTO orders(order_id,idempotency_key,channel,customer_id,customer_name,sku,product_name,quantity,unit_price,subtotal,shipping,total,payment_method,status,payment_confirmation_status,created_at,created_ms,updated_at)
    VALUES ('STAGING-SYN-1','stage-idem','TELEGRAM','999999999','Synthetic','MUSE-1','Synthetic digital',1,20000,20000,0,20000,'QRIS','MENUNGGU_PEMBAYARAN','',?,?,?)`).bind(now.toISOString(),now.getTime(),now.toISOString()).run();
    await db.prepare(`INSERT INTO qris_payments(order_id,provider,provider_order_id,amount,base_amount,unique_code,expected_amount,qris_payload,qris_mode,status,expires_at,created_at,updated_at)
    VALUES ('STAGING-SYN-1','internal_qris','STAGE-PAY-1',20007,20000,7,20007,'synthetic','STATIC_FALLBACK','PENDING',?,?,?)`).bind(future.toISOString(),now.toISOString(),now.toISOString()).run();
    const body=JSON.stringify({source_app:'com.gojek.gopaymerchant',title:'Pembayaran QRIS masuk',text:'Kamu menerima pembayaran sebesar Rp 20.007 dari Pelanggan Uji via QRIS.'});
    const request=()=>mf.dispatchFetch('http://staging.local/api/v1/mutations/ingest',{method:'POST',headers:{'content-type':'application/json','X-Device-Token':fixtureToken},body});
    const first=await request(),result=await first.json();
    assert.equal(first.status,200,JSON.stringify({status:result.status,error:result.error}));
    assert.equal(result.status,'MATCHED');
    assert.equal(result.post_payment.receipt,'REVIEW_REQUIRED');
    assert.equal(result.post_payment.product,'DELIVERED');
    assert.equal((await db.prepare("SELECT status FROM digital_fulfillments WHERE order_id='STAGING-SYN-1'").first()).status,'DELIVERED');
    assert.equal((await db.prepare("SELECT COUNT(*) AS c FROM account_sold_archive WHERE order_id='STAGING-SYN-1'").first()).c,1);
    assert.ok(calls.filter(x=>x==='telegram-mock').length>=3);
    const receipts=await db.prepare("SELECT status FROM outbox WHERE event_type='PAID_RECEIPT'").all();
    assert.equal(receipts.results.length,1);assert.equal(receipts.results[0].status,'FAILED');
    const afterFirst=calls.length;
    const second=await request();
    assert.equal((await second.json()).status,'DUPLICATE');
    assert.equal(calls.length,afterFirst);
    const approved=await db.prepare("SELECT COUNT(*) AS total FROM order_events WHERE event_type='PAYMENT_APPROVED'").first();
    assert.equal(approved.total,1);
    const settled=await db.prepare("SELECT status FROM orders WHERE order_id='STAGING-SYN-1'").first();
    assert.equal(settled.status,'DIBAYAR');
    assert.equal(calls.includes('blocked-network'),false);
    console.log('WORKER_RUNTIME_PASS: real workerd, D1, Durable Object, synthetic payment, receipt failure, digital vault delivery via mocked Telegram, duplicate event, one approval; outbound all mocked/blocked.');
  }finally{clearTimeout(timeout);await mf.dispose();}
})().catch(error=>{console.error(error.stack??error.message);process.exitCode=1;});
