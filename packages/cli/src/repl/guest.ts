// The guest's whole API (`docs/tap.d.ts`): three globals over argc-repl's
// prelude. `tap` is the frozen session project, refreshed every turn;
// `call(path, params?, options?)` (+ `call.raw`) reaches upstream; and
// `file(path)` is a `TapFile` handle whose methods run on the host. No bytes
// of an upload or a download cross into the guest: handles travel as
// `{ $file, path }` markers. Every authority stays in the host dispatcher;
// this source is trusted, hashed into the snapshot ABI, and depends on no
// installed site.

/** Top-level names user code may not redeclare (besides `tap`, `_`, `console`). */
export const GLOBALS = ['call', 'file'] as const

/** The custom projection: a `TapFile` shows as `{ $file, path, bytes, contentType }`. */
export const VIEW = '__tapView'

// A stream lives for one turn: `tap` is a new object every turn, so a
// generator resumed in a later turn finds `tap!==t` before it yields
// another batch it already holds, and \`stream.stale\` refuses it.
export const prelude = String.raw`
const __fileProto={
 read(as){return __async('file.read',this.path,as)},
 async *stream(as,o){
  const s=__sync('stream.open',this.path,as,o),t=tap
  const live=()=>{if(tap!==t)__sync('stream.stale')}
  try{
   for(;;){
    const w=__sync('stream.next',s.id)
    if(w.chunk){live();yield w.chunk}
    else for(let i=0;i<w.items.length;i+=s.batchSize){live();yield w.items.slice(i,i+s.batchSize)}
    if(w.done)return
   }
  }finally{__sync('stream.close',s.id)}
 },
 async write(data,o){const r=await __async('file.write',this.path,__isFile(data)?{$file:true,path:data.path,contentType:data.contentType}:data,o);this.bytes=r.bytes;return r},
 async append(data,o){const r=await __async('file.append',this.path,data,o);this.bytes=undefined;return r},
 list(){return __async('file.list',this.path)},
 exists(){return __async('file.exists',this.path)},
 stat(){return __async('file.stat',this.path)},
 rm(o){return __async('file.rm',this.path,o)},
}
const __file=m=>Object.assign(Object.create(__fileProto),m)
// A handle is any object carrying the prototype's own methods: one made by
// file(), or the revived last value given them back (no setPrototypeOf).
const __isFile=x=>!!x&&typeof x==='object'&&x.$file===true&&x.read===__fileProto.read
const __toHost=(x,d)=>{
 if(!x||typeof x!=='object'||d>16)return x
 if(__isFile(x))return {$file:true,path:x.path,contentType:x.contentType}
 if(Array.isArray(x))return x.map(v=>__toHost(v,d+1))
 const p=Object.getPrototypeOf(x)
 if(p!==Object.prototype&&p!==null)return x
 const o={}
 for(const k of Object.keys(x))o[k]=__toHost(x[k],d+1)
 return o
}
const __fromHost=x=>x&&typeof x==='object'&&x.$file===true&&typeof x.path==='string'&&!Array.isArray(x)?__file(x):x
const file=(path,o)=>__file(__sync('file.open',path,o))
const call=Object.freeze(Object.assign(
 async(path,params,options)=>__fromHost(await __async('call',path,__toHost(params,0),__toHost(options,0))),
 {raw:async(site,url,options)=>__async('call.raw',site,url,__toHost(options,0))}
))
const ${VIEW}=(x,d)=>{
 if(__isFile(x))return {$file:true,path:x.path,...(x.bytes===undefined?{}:{bytes:x.bytes}),contentType:x.contentType}
 if(x===call)return 'call(path, params?, options?)'
 if(x===call.raw)return 'call.raw(site, urlOrPath, options?)'
 if(x===file)return 'file(path, options?)'
}
`

/**
 * Every turn: the project, and `_` regains its `TapFile` methods (copied
 * onto the revived object: the interpreter has no `setPrototypeOf`).
 */
export const refresh =
	"tap=__freeze(__context());if(_&&typeof _==='object'&&!Array.isArray(_)&&_.$file===true&&typeof _.path==='string')Object.assign(_,__fileProto);"

/** Effects of the dispatched host operations: only these may reserve one. */
const WRITES = new Set([
	'call',
	'call.raw',
	'file.write',
	'file.append',
	'file.rm',
])

export function effectOf(op: string): 'read' | 'write' {
	return WRITES.has(op) ? 'write' : 'read'
}
