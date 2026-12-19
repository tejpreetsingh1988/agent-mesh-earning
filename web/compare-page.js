// Externalized verbatim from compare.html inline script (CSP: script-src
// without 'unsafe-inline'). Loaded with defer; original ran at
// end of body after the elements it wires.
(function(){
var params=new URLSearchParams(location.search),qa=(params.get("a")||"").toUpperCase(),qb=(params.get("b")||"").toUpperCase(),qc=(params.get("c")||"").toUpperCase();
if(qa&&qb){location.replace("./?ticker="+encodeURIComponent(qa)+"&compare="+encodeURIComponent(qb)+(qc?"&compare2="+encodeURIComponent(qc):""));return;}
var dir=[];
fetch("companies/companies.json").then(function(r){return r.json();}).then(function(d){dir=d||[];
 document.getElementById("cmp-list").innerHTML=dir.map(function(c){return '<option value="'+c.ticker+'">'+c.name.replace(/</g,"&lt;")+"</option>";}).join("");
 if(qa)document.getElementById("cmp-a").value=qa;}).catch(function(){});
try{var recent=JSON.parse(localStorage.getItem("el:recent-compares")||"[]");
 if(Array.isArray(recent)&&recent.length)document.getElementById("cmp-recent").innerHTML="<h2>Your recent compares</h2><p>"+recent.slice(0,6).map(function(x){return '<a class="chip" href="compare?a='+encodeURIComponent(x.a)+"&amp;b="+encodeURIComponent(x.b)+'">'+x.a+" vs "+x.b+"</a>";}).join(" ")+"</p>";}catch(e){}
function resolve(v){v=String(v||"").trim().toUpperCase();if(!v)return null;
 var hit=dir.find(function(c){return String(c.ticker).toUpperCase()===v;})||dir.find(function(c){return String(c.name).toUpperCase()===v;});
 return hit?String(hit.ticker).toUpperCase():null;}
document.getElementById("cmp-form").addEventListener("submit",function(e){e.preventDefault();
 var a=resolve(document.getElementById("cmp-a").value),b=resolve(document.getElementById("cmp-b").value),c=resolve(document.getElementById("cmp-c").value);
 var s=document.getElementById("cmp-status");
 if(!a||!b){s.textContent="Pick companies from the 169-company directory list — free-typed names that do not match exactly are not guessed.";return;}
 if(a===b){s.textContent="Pick two different companies.";return;}
 location.href="./?ticker="+encodeURIComponent(a)+"&compare="+encodeURIComponent(b)+(c&&c!==a&&c!==b?"&compare2="+encodeURIComponent(c):"");});
})();
