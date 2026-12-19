// Externalized verbatim from watchlist.html inline script (CSP: script-src
// without 'unsafe-inline'). Loaded with defer; original ran at
// end of body after the elements it wires.
(function(){
var out=document.getElementById("wl-out"),names={};
function esc(s){return String(s==null?"":s).replace(/[&<>"']/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c];});}
function watch(){try{var v=JSON.parse(localStorage.getItem("el:watchlist")||"[]");return Array.isArray(v)?v.filter(function(t){return /^[A-Z.\-]{1,12}$/.test(t);}):[];}catch(e){return[];}}
function save(l){try{localStorage.setItem("el:watchlist",JSON.stringify(l.slice(-50)));}catch(e){}}
function paint(){var w=watch();
 if(!w.length){out.innerHTML='<p role="status">Nothing starred yet. Open any <a href="./">briefing</a> and press ☆ Watch, or star a name on the <a href="calendar">calendar</a> — it will appear here.</p>';return;}
 out.innerHTML='<ul class="list">'+w.map(function(t){return '<li><a href="./?ticker='+encodeURIComponent(t)+'"><strong>'+esc(t)+"</strong> "+esc(names[t]||"")+'</a> · <a href="companies/'+encodeURIComponent(t)+'">company page</a> · <a href="compare?a='+encodeURIComponent(t)+'">compare</a> <button type="button" class="btn-secondary" data-remove="'+esc(t)+'" aria-label="Remove '+esc(t)+' from watchlist">Remove</button></li>';}).join("")+"</ul><p class=\"meta\">"+w.length+" watched (max 50, oldest drops off).</p>";
 out.querySelectorAll("[data-remove]").forEach(function(b){b.addEventListener("click",function(){save(watch().filter(function(x){return x!==b.dataset.remove;}));paint();});});}
fetch("companies/companies.json").then(function(r){return r.json();}).then(function(d){(d||[]).forEach(function(c){names[String(c.ticker).toUpperCase()]=c.name;});paint();}).catch(paint);
document.getElementById("wl-export").addEventListener("click",function(){var a=document.createElement("a");a.href=URL.createObjectURL(new Blob([JSON.stringify({watchlist:watch()},null,2)],{type:"application/json"}));a.download="earnings-ledger-watchlist.json";a.click();setTimeout(function(){URL.revokeObjectURL(a.href);},4000);});
document.getElementById("wl-import").addEventListener("change",function(e){var f=e.target.files[0],s=document.getElementById("wl-io-status");if(!f)return;f.text().then(function(txt){try{var v=JSON.parse(txt),list=Array.isArray(v)?v:v.watchlist;if(!Array.isArray(list))throw 0;var clean=list.map(function(t){return String(t).toUpperCase();}).filter(function(t){return /^[A-Z.\-]{1,12}$/.test(t);});save(Array.from(new Set(watch().concat(clean))));s.textContent="Imported — "+watch().length+" watched now.";paint();}catch(x){s.textContent="That file was not a watchlist JSON — nothing changed.";}});});
document.getElementById("wl-finra").addEventListener("click",function(){
 var box=document.getElementById("wl-finra-out"),w=watch();
 if(!w.length){box.innerHTML='<p class="meta">Star a company first — then one FINRA file covers the whole list.</p>';return;}
 box.innerHTML='<p class="meta">Fetching the latest FINRA Reg SHO daily file…</p>';
 function tryDay(back){var d=new Date(Date.now()-back*86400000),iso=d.toISOString().slice(0,10),file=iso.replace(/-/g,"");
  return fetch("https://cdn.finra.org/equity/regsho/daily/CNMSshvol"+file+".txt").then(function(r){if(!r.ok)throw 0;return r.text();})
  .then(function(txt){var rows={};txt.split(/\r?\n/).forEach(function(line){var p=line.split("|");if(p.length>=5)rows[p[1]]={short:Number(p[2]),total:Number(p[4])};});
   var found=w.filter(function(t){return rows[t]&&rows[t].total>0;}).sort(function(a,b){return rows[b].short/rows[b].total-rows[a].short/rows[a].total;});
   box.innerHTML="<h2>Short-sale volume — "+iso+"</h2>"+(found.length?'<ul class="list">'+found.map(function(t){var r=rows[t];return "<li><strong>"+esc(t)+"</strong> "+(r.short/r.total*100).toFixed(1)+'% short volume <span class="meta">('+r.short.toLocaleString("en-CA")+" of "+r.total.toLocaleString("en-CA")+" shares)</span></li>";}).join("")+"</ul>":'<p class="meta">None of your watchlist appeared in that file.</p>')
   +(w.length>found.length?'<p class="meta">Not in file: '+w.filter(function(t){return found.indexOf(t)<0;}).map(esc).join(", ")+" — shown as absent, never 0%.</p>":"")
   +'<p class="meta">FINRA Reg SHO daily short-sale <em>flow</em>, not short interest — it includes market-maker hedging and says nothing about bearish positioning by itself. Source: cdn.finra.org CNMSshvol'+file+".txt, fetched only because you pressed the button.</p>";})
  .catch(function(){if(back<5)return tryDay(back+1);box.innerHTML='<p class="meta">FINRA file unreachable right now — nothing estimated.</p>';});}
 tryDay(1);});
})();
