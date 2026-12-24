import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Worker } from "node:worker_threads";

export type Attachment = { name:string; text?:string; image?:Buffer; document?:Buffer; extension?:string };
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const textTypes = new Set([".txt",".md",".json",".csv",".ts",".tsx",".js",".jsx",".py",".cpp",".c",".h",".html",".css",".yaml",".yml",".xml",".sql",".log"]);

export async function readAttachment(file:string):Promise<Attachment> {
  const info = await fs.stat(file);
  if (!info.isFile()) throw new Error("Choose a file to attach.");
  const name = path.basename(file), extension = path.extname(file).toLowerCase();
  const image = [".png",".jpg",".jpeg",".webp"].includes(extension);
  if (image && info.size > MAX_IMAGE_BYTES) throw new Error("Images must be up to 5 MB.");
  if (!image && extension !== ".docx" && extension !== ".pdf" && !textTypes.has(extension)) throw new Error("Unsupported attachment: " + name);
  const bytes = await fs.readFile(file);
  if (image) {
    const valid = extension === ".png" ? bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
      : extension === ".webp" ? bytes.toString("ascii",0,4)==="RIFF" && bytes.toString("ascii",8,12)==="WEBP"
      : bytes[0]===255 && bytes[1]===216 && bytes[2]===255;
    if (!valid) throw new Error("Invalid image: " + name);
    return {name,image:bytes,extension};
  }
  if (extension === ".pdf") {
    if (!bytes.subarray(0,1024).includes(Buffer.from("%PDF-"))) throw new Error("Invalid PDF: " + name);
    return {name,document:bytes,extension};
  }
  const text = extension === ".docx"
    ? await extractDocument("docx",bytes,AbortSignal.timeout(90000))
    : new TextDecoder("utf-8",{fatal:true}).decode(bytes);
  if (!text.trim()) throw new Error("No readable text in " + name + ".");
  return {name,text,...(extension === ".docx" ? {document:bytes} : {}),extension};
}

export function extractPdf(bytes:Buffer,signal:AbortSignal) {
  return extractDocument("pdf",bytes,signal);
}

async function extractDocument(kind:"pdf"|"docx",bytes:Buffer, signal:AbortSignal):Promise<string> {
  signal.throwIfAborted();
  const worker = new Worker(path.join(__dirname,"documentExtract.js"),{workerData:{bytes,kind},resourceLimits:{maxOldGenerationSizeMb:256}});
  return await new Promise<string>((resolve,reject)=>{
    let settled = false;
    const finish = (error?:Error, text?:string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort",abort);
      void worker.terminate();
      if (error) reject(error); else resolve(text ?? "");
    };
    const abort = () => finish(new Error("Document extraction cancelled."));
    const timer = setTimeout(()=>finish(new Error("Document extraction timed out.")),90000);
    signal.addEventListener("abort",abort,{once:true});
    worker.once("message",(value:unknown)=> typeof value === "string" ? finish(undefined,value) : finish(new Error("Could not extract document text.")));
    worker.once("error",error=>finish(error));
    worker.once("exit",code=>{ if (!settled) finish(new Error("Document extraction stopped (" + code + ").")); });
    if (signal.aborted) abort();
  });
}
