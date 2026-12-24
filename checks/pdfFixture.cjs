// Small, self-contained test document. No personal files or downloads.
module.exports = function pdfFixture() {
  const stream = "BT /F1 12 Tf 40 150 Td (Room attachment test) Tj ET\n";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Length "+stream.length+" >>\nstream\n"+stream+"endstream"
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [];
  for (const [index,value] of objects.entries()) {
    offsets.push(String(pdf.length).padStart(10,"0")+" 00000 n \n");
    pdf += (index+1)+" 0 obj\n"+value+"\nendobj\n";
  }
  const xref = pdf.length;
  pdf += "xref\n0 6\n0000000000 65535 f \n"+offsets.join("");
  pdf += "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n"+xref+"\n%%EOF\n";
  return Buffer.from(pdf);
};
