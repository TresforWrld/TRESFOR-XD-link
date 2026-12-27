/* ANICADE Store Telegram bot: search official APK catalogue, send APK document.
   Env: TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET (optional)
   Webhook: POST /telegram/webhook ; health GET /telegram/health */
const CATALOG='https://anicadetech.xyz/apk/api/v1/apps.json';
let cache={at:0,apps:[]};
async function catalog(){ if(Date.now()-cache.at<10*60e3&&cache.apps.length)return cache.apps;
 const r=await fetch(CATALOG); if(!r.ok)throw new Error('catalogue '+r.status);
 const j=await r.json(); cache={at:Date.now(),apps:j.apps||[]}; return cache.apps; }
function search(apps,q){ q=q.toLowerCase().trim(); if(!q)return apps.slice(0,8);
 return apps.map(a=>{const n=(a.name||'').toLowerCase(),p=(a.package||'').toLowerCase(),c=(a.category||'').toLowerCase();
  let s=n===q?100:n.startsWith(q)?80:n.includes(q)?60:p.includes(q)?40:c.includes(q)?20:0;return[a,s]})
 .filter(x=>x[1]).sort((a,b)=>b[1]-a[1]).slice(0,8).map(x=>x[0]); }
async function tg(method,body){ const t=process.env.TELEGRAM_BOT_TOKEN; if(!t)throw new Error('TELEGRAM_BOT_TOKEN missing');
 const r=await fetch(`https://api.telegram.org/bot${t}/${method}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
 const j=await r.json().catch(()=>({})); if(!j.ok)throw new Error(j.description||method+' failed'); return j.result; }
const BACKEND=process.env.PUBLIC_BASE_URL||'https://tresfor-xd-link.onrender.com';
const OWN={'xyz.anicade.store':'anicade-store.apk','xyz.anicade.runner':'anicade-runner.apk','xyz.anicade.launcher':'anicade-launcher.apk','xyz.anicade.wallpapers':'anipin.apk','xyz.anicade.widgets':'anicade-widgets.apk','animeanicade.app':'anicade.apk'};
function fileUrl(a){ return OWN[a.package]?`${BACKEND}/downloads/${OWN[a.package]}`:`${BACKEND}/apk-download?package=${encodeURIComponent(a.package)}`; }
async function sendDocumentUpload(chat,a,caption){ const t=process.env.TELEGRAM_BOT_TOKEN; if(!t)throw new Error('TELEGRAM_BOT_TOKEN missing');
 // Catalogue download.url is a browser service-worker route (anicadetech.xyz/apk/download/…)
 // that returns 412 to non-browser fetchers — Telegram cannot fetch it at any size.
 // Fetch the real file from the backend ourselves and upload it (bot upload limit 50 MB).
 const r=await fetch(fileUrl(a),{headers:{'user-agent':'ANICADE-Store-Bot/1.0'}});
 if(!r.ok)throw new Error('APK fetch '+r.status);
 const buf=Buffer.from(await r.arrayBuffer());
 if(buf.length>50*1024*1024){const e=new Error('too-large');e.code='TOO_LARGE';e.bytes=buf.length;throw e;}
 if(buf.length<4||buf[0]!==0x50||buf[1]!==0x4b)throw new Error('APK fetch did not return a package file');
 const form=new FormData();
 form.append('chat_id',String(chat)); form.append('caption',caption);
 form.append('document',new Blob([buf],{type:'application/vnd.android.package-archive'}),`${a.package}.apk`);
 const up=await fetch(`https://api.telegram.org/bot${t}/sendDocument`,{method:'POST',body:form});
 const j=await up.json().catch(()=>({})); if(!j.ok)throw new Error(j.description||'sendDocument failed'); return j.result; }
const esc=s=>String(s||'').replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
async function results(chat,q){ const apps=search(await catalog(),q);
 if(!apps.length)return tg('sendMessage',{chat_id:chat,text:`No official app found for “${q}”. Try another name.`});
 return tg('sendMessage',{chat_id:chat,parse_mode:'HTML',
  text:`<b>ANICADE Store results</b>\nTap an app to receive its APK file.`,
  reply_markup:{inline_keyboard:apps.map(a=>[{text:`${a.name} · v${a.version||''} · ${a.size_mb||'?'} MB`,callback_data:'apk:'+a.package}])}}); }
async function sendApk(chat,pkg){ const a=(await catalog()).find(x=>x.package===pkg);
 if(!a)return tg('sendMessage',{chat_id:chat,text:'App not found in catalogue.'});
 const url=a.download&&a.download.url;
 if(!url||a.download.type==='play')return tg('sendMessage',{chat_id:chat,text:`${a.name} is Play Store only.\nhttps://anicadetech.xyz/apk/app/${pkg}`});
 await tg('sendChatAction',{chat_id:chat,action:'upload_document'}).catch(()=>{});
 const bundle=/xapk|apks|bundle/i.test(JSON.stringify(a.download));
 const caption=`${a.name} v${a.version||''}\nOfficial APK from ANICADE Store.${bundle?'\nNote: split bundle — install with ANICADE Store if Android cannot parse it directly.':''}\nhttps://anicadetech.xyz/apk/app/${pkg}`;
 try{ return await sendDocumentUpload(chat,a,caption); }
 catch(e){ console.error('telegram sendApk',pkg,e.message);
  if(e.code==='TOO_LARGE')return tg('sendMessage',{chat_id:chat,text:`${a.name} APK (${(e.bytes/1048576).toFixed(1)} MB) is over Telegram's 50 MB bot upload limit. Download here:\n${url}`});
  return tg('sendMessage',{chat_id:chat,text:`Could not send the ${a.name} APK file just now. Download here:\n${url}`}); } }

/* ---- ANICADE Movies / Anime library (owner-uploaded content only) ----
   Owner registers files he owns/uploads by sending the video/document to the bot
   with caption:  #movie Title | 1080p
                  #anime Title | S01E01 | sub | 720p   (sub|dub)
   Only TELEGRAM_ADMIN_ID may register. Entries may also be seeded in
   media-library.json [{kind,title,episode,lang,quality,file_id,media_type}].
   Users: /movie <name>  /anime <name> -> pick language (anime) -> quality -> file.
   No forwarding/scraping of third-party channels. */
const fs=require('fs'),path=require('path');
let mediaLib=[];
try{mediaLib=JSON.parse(fs.readFileSync(path.join(__dirname,'media-library.json'),'utf8'))||[]}catch(e){}
function parseMediaCaption(cap){ const m=String(cap||'').match(/^#(movie|anime)\s+(.+)$/i); if(!m)return null;
 const parts=m[2].split('|').map(x=>x.trim()); const e={kind:m[1].toLowerCase(),title:parts[0]||'Untitled',episode:'',lang:'',quality:''};
 for(const part of parts.slice(1)){ if(/^(sub|dub|subbed|dubbed)$/i.test(part))e.lang=/dub/i.test(part)?'dub':'sub';
  else if(/^\d{3,4}p$/i.test(part))e.quality=part.toLowerCase();
  else if(/^s\d+e\d+$/i.test(part)||/^ep?\s*\d+$/i.test(part))e.episode=part.toUpperCase(); }
 return e; }
function searchMedia(kind,q){ q=String(q||'').toLowerCase().trim();
 return mediaLib.map((e,i)=>[e,i]).filter(([e])=>e.kind===kind&&(!q||e.title.toLowerCase().includes(q))).slice(0,8); }
async function mediaResults(chat,kind,q){ const hits=searchMedia(kind,q);
 if(!hits.length)return tg('sendMessage',{chat_id:chat,text:`No ${kind} found for "${q}" in the ANICADE library yet.`});
 const seen=new Map(); for(const [e,i] of hits){const k=e.title.toLowerCase()+'|'+(e.episode||''); if(!seen.has(k))seen.set(k,[e,i]);}
 return tg('sendMessage',{chat_id:chat,parse_mode:'HTML',text:`<b>${kind==='anime'?'ANIME ANICADE':'ANICADE Movies'} results</b>\nTap a title:`,
  reply_markup:{inline_keyboard:[...seen.values()].map(([e,i])=>[{text:`${e.title}${e.episode?' · '+e.episode:''}`,callback_data:'med:'+i}])}}); }
async function mediaOptions(chat,idx){ const base=mediaLib[idx]; if(!base)return tg('sendMessage',{chat_id:chat,text:'That title is no longer available.'});
 const variants=mediaLib.map((e,i)=>[e,i]).filter(([e])=>e.kind===base.kind&&e.title.toLowerCase()===base.title.toLowerCase()&&(e.episode||'')===(base.episode||''));
 return tg('sendMessage',{chat_id:chat,parse_mode:'HTML',
  text:`<b>${esc(base.title)}${base.episode?' · '+esc(base.episode):''}</b>\nChoose ${base.kind==='anime'?'language and ':''}quality:`,
  reply_markup:{inline_keyboard:variants.map(([e,i])=>[{text:`${e.lang?(e.lang==='dub'?'English Dub':'Japanese Sub')+' · ':''}${e.quality||'Standard'}`,callback_data:'medf:'+i}])}}); }
async function mediaSend(chat,idx){ const e=mediaLib[idx]; if(!e||!e.file_id)return tg('sendMessage',{chat_id:chat,text:'File not available.'});
 await tg('sendChatAction',{chat_id:chat,action:e.media_type==='video'?'upload_video':'upload_document'}).catch(()=>{});
 const caption=`${e.title}${e.episode?' · '+e.episode:''}${e.lang?' · '+(e.lang==='dub'?'English Dub':'Japanese Sub'):''}${e.quality?' · '+e.quality:''}\nANICADE TECH`;
 return e.media_type==='video'
  ? tg('sendVideo',{chat_id:chat,video:e.file_id,caption,supports_streaming:true})
  : tg('sendDocument',{chat_id:chat,document:e.file_id,caption}); }
async function mediaRegister(m){ const e=parseMediaCaption(m.caption); if(!e)return false;
 const admin=process.env.TELEGRAM_ADMIN_ID;
 if(!admin||String(m.from&&m.from.id)!==String(admin)){
   await tg('sendMessage',{chat_id:m.chat.id,text:admin?'Only the owner can add files to the library.':`Library registration is locked. Owner: set TELEGRAM_ADMIN_ID=${m.from&&m.from.id} on the server, then resend.`}).catch(()=>{});
   return true; }
 const f=m.video||m.document; if(!f)return false;
 e.file_id=f.file_id; e.media_type=m.video?'video':'document'; mediaLib.push(e);
 await tg('sendMessage',{chat_id:m.chat.id,text:`Added to ${e.kind} library: ${e.title}${e.episode?' '+e.episode:''}${e.lang?' '+e.lang:''}${e.quality?' '+e.quality:''} (library: ${mediaLib.length}). Note: runtime entries reset on server restart — seed media-library.json for permanence.`});
 return true; }

async function update(u){ if(u.callback_query){const c=u.callback_query;
   await tg('answerCallbackQuery',{callback_query_id:c.id,text:'Preparing APK…'}).catch(()=>{});
   if(c.data&&c.data.startsWith('apk:'))return sendApk(c.message.chat.id,c.data.slice(4));
   if(c.data&&c.data.startsWith('medf:'))return mediaSend(c.message.chat.id,+c.data.slice(5));
   if(c.data&&c.data.startsWith('med:'))return mediaOptions(c.message.chat.id,+c.data.slice(4)); return;}
 const m=u.message; if(!m)return; const chat=m.chat.id;
 if((m.video||m.document)&&m.caption&&/^#(movie|anime)\b/i.test(m.caption))return mediaRegister(m);
 if(!m.text)return; const text=m.text.trim();
 if(/^\/start/.test(text))return tg('sendMessage',{chat_id:chat,parse_mode:'HTML',text:'<b>ANICADE Store Bot</b>\nSearch 6,000+ official Android apps and games.\n\nSend an app name, e.g. <code>Spotify</code>, or use /search WhatsApp.\nMovies: /movie &lt;name&gt; · Anime: /anime &lt;name&gt;'});
 if(/^\/myid/.test(text))return tg('sendMessage',{chat_id:chat,text:'Your Telegram ID: '+(m.from&&m.from.id)});
 const mm=text.match(/^\/(movie|anime)\s*(.*)$/i); if(mm)return mediaResults(chat,mm[1].toLowerCase(),mm[2]);
 const q=text.replace(/^\/search\s*/i,''); return results(chat,q); }
async function handle(req,res,url){ if(url.pathname==='/telegram/health'){res.writeHead(200,{'content-type':'application/json'});
   res.end(JSON.stringify({ok:true,botConfigured:!!process.env.TELEGRAM_BOT_TOKEN}));return true;}
 if(url.pathname!=='/telegram/webhook')return false;
 if(req.method!=='POST'){res.writeHead(405);res.end();return true;}
 const secret=process.env.TELEGRAM_WEBHOOK_SECRET;
 if(secret&&req.headers['x-telegram-bot-api-secret-token']!==secret){res.writeHead(403);res.end();return true;}
 let body=''; for await(const ch of req)body+=ch;
 res.writeHead(200,{'content-type':'application/json'});res.end('{"ok":true}');
 try{await update(JSON.parse(body||'{}'));}catch(e){console.error('telegram',e.message);} return true; }
module.exports={handle,search,catalog,sendApk,_test:{esc,fileUrl,parseMediaCaption,searchMedia,mediaLib:()=>mediaLib}};
