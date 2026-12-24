import { parentPort, workerData } from "node:worker_threads";

async function main():Promise<string> {
  const {kind,bytes} = workerData as {kind:"pdf"|"docx";bytes:Uint8Array};
  if (kind === "docx") {
    const mammoth = require("mammoth") as {extractRawText(input:{buffer:Buffer}):Promise<{value:string}>};
    return (await mammoth.extractRawText({buffer:Buffer.from(bytes)})).value;
  }
  const {getDocumentProxy,extractText} = await import("unpdf");
  const pdf = await getDocumentProxy(bytes,{maxImageSize:16_777_216,verbosity:0});
  try {
    const chunks:string[] = [];
    for (let start=1;start<=pdf.numPages;start+=16) {
      const pages = Array.from({length:Math.min(16,pdf.numPages-start+1)},(_,i)=>start+i);
      chunks.push((await extractText(pdf,{pages,mergePages:true})).text);
    }
    return chunks.join("\n");
  } finally { await pdf.loadingTask.destroy(); }
}
void main().then(text=>parentPort?.postMessage(text),()=>parentPort?.postMessage(null));
