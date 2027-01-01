// Safari before 15.4 (and 16 for `any`) lacks AbortSignal.timeout, AbortSignal.any and throwIfAborted, and the
// app's requests use them in many places. app/layout.tsx runs this before any bundle; it adds only what is
// missing. Old syntax on purpose: the browsers it is for may not parse newer code. A signal made by `any` is held
// only weakly by the ones it follows, where the browser can, so that a long-lived one does not keep each alive.
export const ABORT_SIGNAL_POLYFILL = `(function(){var A=window.AbortSignal,C=window.AbortController;if(!A||!C)return;
function fail(m,n){try{return new DOMException(m,n)}catch(_){var e=new Error(m);e.name=n;return e}}
if(!A.timeout)A.timeout=function(ms){var c=new C();setTimeout(function(){c.abort(fail("signal timed out","TimeoutError"))},ms);return c.signal};
if(!A.any)A.any=function(list){var c=new C(),i,r=window.WeakRef?new WeakRef(c):{deref:function(){return c}};function stop(e){var d=r.deref();if(d)d.abort(e.target.reason);for(var j=0;j<list.length;j++)list[j].removeEventListener("abort",stop)}
for(i=0;i<list.length;i++)if(list[i].aborted){c.abort(list[i].reason);return c.signal}
for(i=0;i<list.length;i++)list[i].addEventListener("abort",stop);return c.signal};
if(!A.prototype.throwIfAborted)A.prototype.throwIfAborted=function(){if(this.aborted)throw this.reason!==undefined?this.reason:fail("signal is aborted without reason","AbortError")};})();`;
