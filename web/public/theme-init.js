/* applique le thème choisi avant le premier affichage (évite un éclair de la mauvaise couleur) */
try{var p=JSON.parse(localStorage.getItem("prefs")||"{}"),r=document.documentElement,d=matchMedia("(prefers-color-scheme: dark)").matches,t=p.theme||"auto";
var m={light:"light",sand:"light",dark:"dark",ocean:"dark",night:"dark",contrast:"contrast"};
r.dataset.scheme=t==="auto"||!m[t]?(d?"dark":"light"):m[t];r.dataset.palette=t==="auto"?"":t;r.dataset.accent=p.accent||"green";r.dataset.ui=p.v>=5&&p.ui?p.ui:"elsass";r.dataset.mapdark=p.v>=2&&p.darkMap===false?"0":"1"}catch(e){}

// Le lancement démarre quand Android retire son écran natif. Le délai couvre un signal manqué.
if (window.androidBridge) {
  document.documentElement.classList.add("native-launch");
  setTimeout(() => document.documentElement.classList.remove("native-launch"), 3200);
}

// François SIROUX
