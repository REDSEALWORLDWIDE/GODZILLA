/* EN <-> JP toggle. Any element with data-en / data-ja is swapped; choice is remembered. */
(()=>{const KEY='gz_lang',fns=[];let lang='en';
try{lang=localStorage.getItem(KEY)==='ja'?'ja':'en'}catch(e){}
function apply(){document.documentElement.lang=lang;
  document.querySelectorAll('[data-en]').forEach(e=>e.textContent=e.dataset[lang]);
  const b=document.getElementById('langBtn');if(b)b.textContent=lang=='en'?'日本語':'ENGLISH';
  fns.forEach(f=>f(lang));}
window.SiteLang={get:()=>lang,on:f=>fns.push(f),
  toggle(){lang=lang=='en'?'ja':'en';try{localStorage.setItem(KEY,lang)}catch(e){}apply()}};
addEventListener('DOMContentLoaded',()=>{const b=document.getElementById('langBtn');if(b)b.onclick=SiteLang.toggle;apply()});})();
