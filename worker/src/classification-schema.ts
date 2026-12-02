/** Validate generated metadata before changing existing document/memory state. */
const DOCUMENT_CLASSES=new Set(['requisitos','financiero','legal','codigo','email','factura','contrato','manual','otro']);
const MEMORY_CLASSES=new Set(['fact','preference','episodic','procedural','semantic','instruction','note']);
function object(v:unknown):asserts v is Record<string,unknown>{if(!v||typeof v!=='object'||Array.isArray(v))throw new Error('Invalid classification schema');}
export type DocumentClassification={doc_class:string;language?:string;summary_short?:string;summary_medium?:string;summary_long?:string};
export function documentClassification(v:unknown):DocumentClassification{
 object(v);if(typeof v.doc_class!=='string'||!DOCUMENT_CLASSES.has(v.doc_class))throw new Error('Invalid document class');
 if(v.language!==undefined && (typeof v.language!=='string'||!/^[a-z]{2}$/i.test(v.language)))throw new Error('Invalid language');
 for(const key of ['summary_short','summary_medium','summary_long'])if(v[key]!==undefined&&typeof v[key]!=='string')throw new Error('Invalid document summary');
 return v as DocumentClassification;
}
export type MemoryClassification={memory_class:string;type?:string|null;category?:string|null};
export function memoryClassification(v:unknown):MemoryClassification{
 object(v);if(typeof v.memory_class!=='string'||!MEMORY_CLASSES.has(v.memory_class))throw new Error('Invalid memory class');
 for(const [key,max] of [['type',32],['category',64]] as const)if(v[key]!==undefined&&v[key]!==null&&(typeof v[key]!=='string'||v[key].length>max))throw new Error('Invalid memory metadata');
 return v as MemoryClassification;
}
export type ConflictVerdict={contradicts:boolean;confidence:number;reason?:string};
export function conflictVerdict(v:unknown):ConflictVerdict{
 object(v);if(typeof v.contradicts!=='boolean'||typeof v.confidence!=='number'||!Number.isFinite(v.confidence)||v.confidence<0||v.confidence>1|| (v.reason!==undefined&&typeof v.reason!=='string'))throw new Error('Invalid conflict verdict');
 return v as ConflictVerdict;
}
