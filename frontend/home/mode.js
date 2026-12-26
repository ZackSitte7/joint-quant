const served = location.protocol==="http:" && location.hostname==="127.0.0.1" && location.pathname.startsWith("/Quant/baseline/");
const live = served && !new URLSearchParams(location.search).has("practice");

const simulated=served&&!live;
// Support rolling out chart updates while an earlier trading session is still open.
// Only chart reads can use the local companion. Orders always stay on the main origin.
let chartCompanion=live&&new URLSearchParams(location.search).get("charts")==="5354";
if(live){
  const sameOriginFetch=window.fetch.bind(window);
  window.fetch=(input,options)=>{
    if(chartCompanion&&typeof input==="string"&&(!options?.method||options.method==="GET")&&
       (input.startsWith("/api/bars?")||input==="/api/reminders"))
      return sameOriginFetch("http://127.0.0.1:5354"+input,options);
    return sameOriginFetch(input,options);
  };
}
