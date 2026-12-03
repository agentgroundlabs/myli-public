/** Original local PWA assets. No offline cache, remote assets or embedded credentials. */
export const pwaManifest={id:'/',name:'MANNA',short_name:'MANNA',lang:'ko',start_url:'/',scope:'/',display:'standalone',background_color:'#f8f5ee',theme_color:'#172638',description:'행사에서 서로에게 필요한 대화를 찾는 MANNA',icons:[{src:'/icons/manna.svg',sizes:'any',type:'image/svg+xml',purpose:'any'}]};
export const pwaIcon='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192"><rect width="192" height="192" rx="40" fill="#172638"/><path d="M43 142V50h22l31 48 31-48h22v92h-24V91l-29 43-29-43v51z" fill="#f8f5ee"/></svg>';
export const pwaWorker=`'use strict';
// Deliberately no fetch interception or cache: participant pages and API data stay network-authenticated.
const eventPath=value=>typeof value==='string'&&/^\\/e\\/[A-Za-z0-9_-]{1,80}$/.test(value)?value:null;
self.addEventListener('push',event=>{let body={};try{body=event.data?event.data.json():{};}catch{}const path=eventPath(body&&typeof body==='object'?body.url:null);if(!path)return;
 event.waitUntil(self.registration.showNotification('MANNA',{body:'MANNA에 새 알림이 있어요',tag:'manna:'+path,icon:'/icons/manna.svg',data:{path}}));
});
self.addEventListener('notificationclick',event=>{event.notification.close();const path=eventPath(event.notification.data&&event.notification.data.path);if(!path)return;
 event.waitUntil((async()=>{const target=new URL(path,self.location.origin).href;const windows=await self.clients.matchAll({type:'window',includeUncontrolled:true});
 for(const client of windows){try{const u=new URL(client.url);if(u.origin===self.location.origin&&u.pathname===path){await client.focus();return;}}catch{}}
 await self.clients.openWindow(target);
 })());
});
self.addEventListener('pushsubscriptionchange',event=>{event.waitUntil((async()=>{for(const client of await self.clients.matchAll({type:'window',includeUncontrolled:true}))client.postMessage({type:'manna-push-subscription-changed'});})());});
`;
