// Externalized verbatim from glossary.html inline script (CSP: script-src
// without 'unsafe-inline'). Loaded with defer; original ran at
// end of body after the elements it wires.
(function(){var i=document.getElementById("glossary-page-search"),c=document.getElementById("glossary-page-count"),rows=[].slice.call(document.querySelectorAll("#glossary-page-items > div"));i.addEventListener("input",function(){var q=i.value.trim().toLowerCase(),n=0;rows.forEach(function(r){var hit=!q||r.textContent.toLowerCase().indexOf(q)>-1;r.hidden=!hit;if(hit)n++;});c.textContent=q?n+" of "+rows.length+" terms match":rows.length+" terms";});})();
