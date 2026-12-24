const fs = require("node:fs/promises");
const {execFileSync} = require("node:child_process");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const pkg = require("../package.json");
const name = pkg.name+"-"+pkg.version+".vsix";

async function main() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),"collab-verify-"));
  try {
    const digest = createHash("sha256").update(await fs.readFile(name)).digest("hex");
    assert.equal((await fs.readFile(name+".sha256","utf8")).trim(),digest+"  "+name);
    execFileSync("python3",["-m","zipfile","-e",name,dir]);
    const root = path.join(dir,"extension");
    assert.deepEqual(require(path.join(root,"package.json")),pkg);
    const {extractPdf,readAttachment} = require(path.join(root,"dist","attachments.js"));
    const text = await extractPdf(require("../checks/pdfFixture.cjs")(),AbortSignal.timeout(15000));
    assert.match(text,/Room attachment test/);
    execFileSync("python3",["-c",`
import zipfile,sys
with zipfile.ZipFile(sys.argv[1],"w") as doc:
    doc.writestr("[Content_Types].xml",'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>')
    doc.writestr("word/document.xml",'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Document test</w:t></w:r></w:p></w:body></w:document>')
`,path.join(dir,"demo.docx")]);
    assert.match((await readAttachment(path.join(dir,"demo.docx"))).text,/Document test/);
    console.log("PASS: VSIX checksum and packaged PDF and DOCX readers.");
  } finally {await fs.rm(dir,{recursive:true,force:true});}
}
main().catch(error=>{console.error(error);process.exitCode=1});
