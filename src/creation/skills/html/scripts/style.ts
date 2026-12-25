export const style = `
*{box-sizing:border-box}
html,body{margin:0;background:#0b2825;color:#102f2c;scroll-snap-type:y proximity}
main{margin:auto;container-type:inline-size;width:100%;max-width:1800px;line-height:1.55;font-family:"PingFang SC","Microsoft YaHei",system-ui,sans-serif}
section{position:relative;isolation:isolate;scroll-snap-align:start;overflow:hidden;min-height:100svh;padding:4cqw 7cqw;background:#fcf9f0;display:flex;flex-direction:column;gap:2cqw;font-size:clamp(17px,1.7cqw,32px);overflow-wrap:anywhere}
header,nav{font-weight:500;display:flex;gap:1.2em;align-items:center;font-size:.76em;letter-spacing:.08em;font-variant-numeric:tabular-nums}
header b{padding-top:.4em;border-top:.2em solid currentColor}
nav a{color:inherit;text-decoration:none;border-bottom:1px solid;padding:.3em 0}
nav a:hover,nav a:focus-visible{color:#dd522b}
article{margin:auto 0}
h1,h2,h3,p,ol,ul,blockquote{margin:0}
h1,h2{font-size:2.38em;line-height:1.21;letter-spacing:-.035em;text-wrap:balance}
h1{font-size:3.25em}
.cover-long h1{font-size:2.62em}
li{text-wrap:pretty}
h3{font-size:1.2em}
article>div{margin-top:1.28em}
:is(.cover,.cover-long) article>div{text-wrap:balance}
.data article>div{margin-top:.9em}
.data td,.data th{padding:.44em .6em}
article>div>*+*,li+li{margin-top:.64em}
strong{font-weight:750;color:#ad4221}
:is(.cover,.cover-long){background:#0c3432;color:#fbf6e6}
:is(.cover,.cover-long) article{width:62%;text-wrap:pretty}
:is(.cover,.cover-long) header,:is(.cover,.cover-long) strong{color:#e0ec98}
:is(.cover,.cover-long):before,:is(.cover,.cover-long):after{content:"";position:absolute;z-index:-1;right:-13%;top:50%;width:47%;aspect-ratio:1;border-radius:50%;transform:translateY(-50%);background:linear-gradient(155deg,#ffeeac 9%,#ff9364 48%,#d44a2c 90%)}
:is(.cover,.cover-long):after{background:repeating-linear-gradient(to bottom,#0c3432 0 .5cqw,transparent .5cqw 1.12cqw);transform:translateY(-33%) skewY(-19deg);border-radius:0}
.feature article,.paper article{display:grid;grid-template-columns:38% minmax(0,1fr);gap:6cqw;align-items:start}
.feature article>div,.paper article>div{margin:0}
.feature h2,.paper h2{font-family:"Songti SC",serif;line-height:1.35}
.feature h2:before,.paper h2:before{content:"";display:block;width:1.4em;height:.1em;background:#de5731;margin:0 0 .53em}
.paper{background:#e4ebdc}
ul,ol{list-style:none;padding:0;counter-reset:item}
li{position:relative;border-top:1px solid #17343140;padding:.65em 0 0 2.2em;counter-increment:item}
li:before{content:counter(item,decimal-leading-zero);color:#ad4221;font-size:.8em;font-weight:650;position:absolute;left:0;top:1em}
blockquote{border-left:.18em solid #db663d;padding-left:1em}
table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums;table-layout:fixed}
td,th{text-align:left;padding:.64em .6em;border-bottom:1px solid #2f524839}
th{font-size:.84em;color:#536b61;border-top:2px solid #103d35}
.bar{width:61%;font-weight:700;background:linear-gradient(90deg,#f8bb83 var(--width),transparent 0) no-repeat left bottom / 100% .3em}
.embedded section{min-height:56.25cqw;font-size:1.72cqw;gap:1.5cqw;padding:3.4cqw 6cqw}
.embedded nav{display:none}
@media screen and (max-width:700px){
main:not(.embedded) article{width:100%;display:block}
main:not(.embedded) article>div{margin-top:1.5em}
main:not(.embedded) h1{font-size:2.5em}
main:not(.embedded) .cover-long h1{font-size:2.05em}
main:not(.embedded) :is(.cover,.cover-long):before,main:not(.embedded) :is(.cover,.cover-long):after{top:0;width:38%}
main:not(.embedded) :is(.cover,.cover-long) article{margin-top:28vw}
main:not(.embedded) section{padding:8cqw 6cqw;gap:10cqw}
}
@page{size:320mm 180mm;margin:0}
@media print{
html,body{background:white;print-color-adjust:exact;-webkit-print-color-adjust:exact}
section{break-before:page;min-height:56.2cqw;font-size:1.72cqw;gap:1.5cqw;padding:3.4cqw 6cqw;overflow:visible}
section:first-child{break-before:auto}
section:is(.cover,.cover-long){overflow:hidden}
section:is(.cover,.cover-long):before{transform:none;top:4.7cqw}
section:is(.cover,.cover-long):after{display:none}
nav{display:none}
}
`
