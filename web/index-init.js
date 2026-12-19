// Legacy-anchor shim, externalized verbatim from index.html (CSP:
// no inline scripts). Runs synchronously in <head> like the original.
/* Legacy anchors -> real routes (IA split): hash never reaches the server, so shim here. Briefing params keep in-page behaviour. */try{var _h=location.hash,_p=new URLSearchParams(location.search);if(!_p.get("ticker")&&!_p.get("sample")&&!_p.get("compare")){var _r={"#calendar-grid-card":"calendar","#glossary-list":"glossary","#methodology":"methodology","#data-third-parties":"methodology#data-third-parties"}[_h];if(_r)location.replace(_r);}}catch(e){}
