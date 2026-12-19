// Externalized verbatim from calendar.html inline script (CSP: script-src
// without 'unsafe-inline'). Loaded with defer; original ran at
// end of body after the elements it wires.
(function(){
var ORCH="https://mesh-orchestrator-proof.tejpreetsingh1988.workers.dev";
var out=document.getElementById("cal-out"),title=document.getElementById("cal-title"),count=document.getElementById("cal-count");
var dir={},days=[],monday=null;
function esc(s){return String(s==null?"":s).replace(/[&<>"']/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c];});}
function watch(){try{var v=JSON.parse(localStorage.getItem("el:watchlist")||"[]");return Array.isArray(v)?v:[];}catch(e){return[];}}
function todayNY(){try{return new Intl.DateTimeFormat("en-CA",{timeZone:"America/New_York",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());}catch(e){return new Date().toISOString().slice(0,10);}}
function mondayOf(iso){var d=new Date(iso+"T00:00:00");d.setDate(d.getDate()-((d.getDay()+6)%7));return d.toISOString().slice(0,10);}
function shift(iso,n){var d=new Date(iso+"T00:00:00");d.setDate(d.getDate()+n*7);return d.toISOString().slice(0,10);}
function fmt(iso){return new Date(iso+"T00:00:00").toLocaleDateString("en-CA",{weekday:"long",month:"long",day:"numeric",year:"numeric"});}
function shown(){var w=watch(),only=document.getElementById("cal-watch-only").checked;
 return days.map(function(day){return{date:day.date,error:day.error,rows:(day.rows||[]).filter(function(r){var t=String(r.ticker||"").toUpperCase();return dir[t]&&(!only||w.indexOf(t)>-1);})};});}
function paint(){var w=watch(),sd=shown(),n=0,allErr=sd.length&&sd.every(function(d){return d.error;});
 title.textContent="Week of "+fmt(monday);
 if(allErr){out.innerHTML='<p role="status">The upstream Nasdaq earnings feed is unavailable for this week. <a href="./">Search any company</a> to run a briefing directly.</p>';count.textContent="";out.setAttribute("aria-busy","false");return;}
 var html=sd.filter(function(d){return d.rows.length||d.error;}).map(function(day){
  if(day.error)return "<h2>"+esc(fmt(day.date))+'</h2><p class="meta">Unavailable for this day.</p>';
  n+=day.rows.length;
  return "<h2>"+esc(fmt(day.date))+(day.date===todayNY()?" · today":"")+"</h2><ul class=\"list\">"+day.rows.map(function(r){
   var t=String(r.ticker||"").toUpperCase(),on=w.indexOf(t)>-1;
   var time=r.time==="before"?" · BMO (ET)":r.time==="after"?" · AMC (ET)":" · time TBA";
   return '<li><button type="button" class="cal-star" data-star="'+esc(t)+'" aria-pressed="'+on+'" aria-label="'+(on?"Remove ":"Add ")+esc(t)+(on?" from":" to")+' watchlist">'+(on?"★":"☆")+'</button> <a href="./?ticker='+encodeURIComponent(t)+'"><strong>'+esc(t)+"</strong> "+esc(dir[t]||r.name||t)+"</a><span class=\"meta\">"+time+"</span> · <a href=\"companies/"+encodeURIComponent(t)+'\">company page</a></li>';
  }).join("")+"</ul>";}).join("");
 out.innerHTML=html||'<p role="status">No directory companies report this week'+(document.getElementById("cal-watch-only").checked?" on your watchlist":"")+'.</p>';
 count.textContent=n+" reporting (directory companies, expected dates)";
 out.setAttribute("aria-busy","false");
 out.querySelectorAll("[data-star]").forEach(function(b){b.addEventListener("click",function(){var t=b.dataset.star,list=watch();list=list.indexOf(t)>-1?list.filter(function(x){return x!==t;}):list.concat(t).slice(-50);try{localStorage.setItem("el:watchlist",JSON.stringify(list));}catch(e){}paint();});});
}
function load(){out.setAttribute("aria-busy","true");title.textContent="Loading…";
 Promise.all([fetch(ORCH+"/calendar?week="+monday).then(function(r){if(!r.ok)throw 0;return r.json();}),
  fetch("companies/companies.json").then(function(r){return r.json();}).catch(function(){return[];})])
 .then(function(res){days=res[0].days||[];dir={};(res[1]||[]).forEach(function(c){dir[String(c.ticker).toUpperCase()]=c.name;});paint();})
 .catch(function(){out.innerHTML='<p role="status">Calendar feed unreachable right now. <a href="./">Search a company</a> instead.</p>';title.textContent="Week of "+fmt(monday);out.setAttribute("aria-busy","false");});}
monday=mondayOf(todayNY());
document.getElementById("cal-prev").addEventListener("click",function(){monday=shift(monday,-1);load();});
document.getElementById("cal-next").addEventListener("click",function(){monday=shift(monday,1);load();});
document.getElementById("cal-this").addEventListener("click",function(){monday=mondayOf(todayNY());load();});
document.getElementById("cal-watch-only").addEventListener("change",paint);
document.getElementById("cal-ics").addEventListener("click",function(){
 var lines=["BEGIN:VCALENDAR","VERSION:2.0","PRODID:-//Earnings Ledger//Calendar//EN"];
 shown().forEach(function(day){day.rows.forEach(function(r){var t=String(r.ticker||"").toUpperCase(),d=day.date.replace(/-/g,"");
  var end=new Date(day.date+"T00:00:00");end.setDate(end.getDate()+1);
  lines.push("BEGIN:VEVENT","UID:"+t+"-"+d+"@earningsbrief.pages.dev","DTSTAMP:"+new Date().toISOString().replace(/[-:]/g,"").split(".")[0]+"Z","DTSTART;VALUE=DATE:"+d,"DTEND;VALUE=DATE:"+end.toISOString().slice(0,10).replace(/-/g,""),"SUMMARY:"+t+" earnings (expected)","DESCRIPTION:Expected report date via Nasdaq calendar; can change. Briefing: https://earningsbrief.pages.dev/?ticker="+t,"END:VEVENT");});});
 lines.push("END:VCALENDAR");
 var a=document.createElement("a");a.href=URL.createObjectURL(new Blob([lines.join("\r\n")],{type:"text/calendar"}));a.download="earnings-calendar.ics";a.click();setTimeout(function(){URL.revokeObjectURL(a.href);},4000);});
load();
})();
