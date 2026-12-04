import { jsPDF } from 'jspdf';

export interface CdmDisputeFormData {
  accountName: string;
  depositMode: string;
  cardNumber: string;
  depositDate: string; // YYYY-MM-DD or DD/MM/YYYY
  depositTime: string;
  exactDepositTime: string;
  cdmMachineId: string;
  complaintNumber: string;
  depositedAmount: string;
  disputedAmount: string;
  denom2000: string;
  denom500: string;
  denom200: string;
  denom100: string;
  depositSlipAvailable: 'Y' | 'N';
  remarks: string;
  distributorName: string;
  distributorLapu: string;
  transactionId: string;
  slipImage?: string | null;
  includeSlipInPdf?: boolean;
}

export function formatDepositDateDisplay(rawDate: string): string {
  const trimmed = (rawDate || '').trim();
  if (!trimmed) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const [yyyy, mm, dd] = trimmed.split('-');
    return `${dd}/${mm}/${yyyy}`;
  }
  return trimmed;
}

type StyledSegment = {
  text: string;
  bold?: boolean;
  red?: boolean;
};

type StyledLine = StyledSegment[];

function getImageDimensions(dataUrl: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth || 800, height: img.naturalHeight || 1000 });
    img.onerror = () => resolve({ width: 800, height: 1000 });
    img.src = dataUrl;
  });
}

function detectImageFormat(dataUrl: string): 'JPEG' | 'PNG' | 'WEBP' {
  if (dataUrl.startsWith('data:image/png')) return 'PNG';
  if (dataUrl.startsWith('data:image/webp')) return 'WEBP';
  return 'JPEG';
}

export async function generateCdmDisputePdf(data: CdmDisputeFormData): Promise<jsPDF> {
  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });

  const startX = 22;
  const col1W = 83;
  const col2W = 83;
  const totalW = col1W + col2W;
  const padX = 2;
  const padY = 2.2;
  const lineH = 4.3;

  doc.setDrawColor(0, 0, 0);
  doc.setLineWidth(0.35);

  let y = 16;

  const setStyle = (bold?: boolean, red?: boolean) => {
    doc.setFont('times', bold ? 'bold' : 'normal');
    if (red) {
      doc.setTextColor(204, 0, 0);
    } else {
      doc.setTextColor(0, 0, 0);
    }
  };

  const wrapParagraph = (text: string, maxW: number, bold?: boolean): string[] => {
    setStyle(bold, false);
    return doc.splitTextToSize(text, maxW) as string[];
  };

  const drawSimpleRow = (
    leftSegments: Array<{ text: string; bold?: boolean; red?: boolean }>,
    rightLines: string[],
    opts?: {
      rightAlign?: 'center' | 'right' | 'left';
      rightBold?: boolean;
      minHeight?: number;
      fontSize?: number;
    }
  ) => {
    const fontSize = opts?.fontSize ?? 10;
    doc.setFontSize(fontSize);

    const renderedLeftLines: StyledLine[] = [];
    for (const seg of leftSegments) {
      const wrapped = wrapParagraph(seg.text, col1W - padX * 2, seg.bold);
      wrapped.forEach(line => {
        renderedLeftLines.push([{ text: line, bold: seg.bold, red: seg.red }]);
      });
    }

    const renderedRightLines: string[] = [];
    for (const rLine of rightLines) {
      if (!rLine) {
        renderedRightLines.push('');
      } else {
        setStyle(opts?.rightBold, false);
        const wrapped = doc.splitTextToSize(rLine, col2W - padX * 2) as string[];
        renderedRightLines.push(...wrapped);
      }
    }

    const lineCount = Math.max(renderedLeftLines.length, renderedRightLines.length, 1);
    const rowH = Math.max(opts?.minHeight ?? 0, lineCount * lineH + padY * 2);

    // Draw outer box & vertical divider
    doc.rect(startX, y, col1W, rowH);
    doc.rect(startX + col1W, y, col2W, rowH);

    // Draw left text (top aligned inside padding)
    renderedLeftLines.forEach((lineSegs, idx) => {
      let curX = startX + padX;
      const curY = y + padY + 3.2 + idx * lineH;
      for (const seg of lineSegs) {
        setStyle(seg.bold, seg.red);
        doc.text(seg.text, curX, curY);
        curX += doc.getTextWidth(seg.text);
      }
    });

    // Draw right text (vertically centered inside row)
    const nonEmptyRight = renderedRightLines.filter(l => l !== '');
    if (nonEmptyRight.length > 0) {
      setStyle(opts?.rightBold, false);
      const blockH = renderedRightLines.length * lineH;
      const startTextY = y + (rowH - blockH) / 2 + 3.2;
      const align = opts?.rightAlign ?? 'center';
      renderedRightLines.forEach((line, idx) => {
        if (!line) return;
        const lineY = startTextY + idx * lineH;
        if (align === 'right') {
          doc.text(line, startX + totalW - padX, lineY, { align: 'right' });
        } else if (align === 'left') {
          doc.text(line, startX + col1W + padX, lineY, { align: 'left' });
        } else {
          doc.text(line, startX + col1W + col2W / 2, lineY, { align: 'center' });
        }
      });
    }

    y += rowH;
  };

  // Row 1: AXIS BANK CUSTOMER NAME/ACCOUNT NAME
  const accountLines = (data.accountName || 'AIRTEL PAYMENTS BANK\n(CORP CODE - 6306)')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);
  drawSimpleRow(
    [{ text: 'AXIS BANK CUSTOMER NAME/ACCOUNT NAME' }],
    accountLines.length > 0 ? accountLines : ['AIRTEL PAYMENTS BANK', '(CORP CODE - 6306)'],
    { rightAlign: 'center' }
  );

  // Row 2: MODE OF DEPOSIT IN CDM
  drawSimpleRow(
    [{ text: 'MODE OF DEPOSIT IN CDM' }],
    [data.depositMode || 'CASH'],
    { rightAlign: 'center' }
  );

  // Row 3: 16 DIGIT CDM CARD NUMBER
  drawSimpleRow(
    [
      { text: '16 DIGIT CDM CARD NUMBER', bold: true, red: true },
      { text: '( If Deposited USING CLIENT + AGENT ID, enter as 5046430000000000 )' },
    ],
    [data.cardNumber || ''],
    { rightAlign: 'center' }
  );

  // Row 4: SELECT DATE OF DEPOSIT
  drawSimpleRow(
    [{ text: 'SELECT DATE OF DEPOSIT (dd-mm-yy)', bold: true, red: true }],
    [formatDepositDateDisplay(data.depositDate)],
    { rightAlign: 'center' }
  );

  // Row 5: SELECT TIME OF DEPOSIT
  drawSimpleRow(
    [
      { text: 'SELECT TIME OF DEPOSIT', bold: true, red: true },
      { text: '(If suspected time range is over 30 minutes, enter the range . Eg: 2.30 to 3.30 PM)' },
    ],
    [data.depositTime || ''],
    { rightAlign: 'center' }
  );

  // Row 6: ENTER THE EXACT DEPOSIT TIME, IF KNOWN
  drawSimpleRow(
    [{ text: 'ENTER THE EXACT DEPOSIT TIME, IF KNOWN(Quoting exact deposit time helps in faster resolution)' }],
    [data.exactDepositTime || ''],
    { rightAlign: 'center' }
  );

  // Row 7: CDM / MACHINE ID
  drawSimpleRow(
    [
      { text: 'CDM / MACHINE ID', bold: true, red: true },
      { text: '(Check from sticker on the machine / ask the Branch)', bold: true, red: true },
    ],
    [data.cdmMachineId || ''],
    { rightAlign: 'center', rightBold: true }
  );

  // Row 8: COMPLAINT NUMBER
  drawSimpleRow(
    [{ text: 'COMPLAINT NUMBER (Received from AXIS Branch)', bold: true, red: true }],
    [data.complaintNumber || ''],
    { rightAlign: 'center', minHeight: 11 }
  );

  // Row 9: DEPOSITED AMOUNT (Rs.)
  drawSimpleRow(
    [{ text: 'DEPOSITED AMOUNT (Rs.)' }],
    [data.depositedAmount || ''],
    { rightAlign: 'right' }
  );

  // Row 10: DISPUTED AMOUNT (Rs.)
  drawSimpleRow(
    [{ text: 'DISPUTED AMOUNT (Rs.)' }],
    [data.disputedAmount || ''],
    { rightAlign: 'right' }
  );

  // Row 11: DENOMINATION FOR TOTAL DEPOSIT MADE (Merged left cell + 5 right sub-rows)
  const subRows = [
    { lines: ['DENOMINATION *Notes =', 'Amount (In Rupees)'], height: 11 },
    { lines: [`2000 *${data.denom2000 ? data.denom2000 : ''}`], height: 13 },
    { lines: [`500 *${data.denom500 ? data.denom500 : ''}`], height: 6.5 },
    { lines: [`200 *${data.denom200 ? data.denom200 : ''}`], height: 6.5 },
    { lines: [`100 *${data.denom100 ? data.denom100 : ''}`], height: 6.5 },
  ];
  const denomTotalH = subRows.reduce((sum, r) => sum + r.height, 0);

  doc.setFontSize(10);
  doc.rect(startX, y, col1W, denomTotalH);
  setStyle(false, false);
  const denomLeftTop = doc.splitTextToSize('DENOMINATION FOR TOTAL DEPOSIT MADE', col1W - padX * 2) as string[];
  const denomLeftNote = doc.splitTextToSize(
    '(IF YOU ALSO KNOW DENOMINATION FOR THE DISPUTED AMOUNT, PLS SHARE IT IN REMARKS)',
    col1W - padX * 2
  ) as string[];
  const allDenomLeftLines = [...denomLeftTop, '', ...denomLeftNote];
  allDenomLeftLines.forEach((line, idx) => {
    if (!line) return;
    doc.text(line, startX + padX, y + padY + 3.2 + idx * lineH);
  });

  let subY = y;
  for (const sr of subRows) {
    doc.rect(startX + col1W, subY, col2W, sr.height);
    setStyle(false, false);
    const blockH = sr.lines.length * lineH;
    const textStartY = subY + (sr.height - blockH) / 2 + 3.2;
    sr.lines.forEach((line, idx) => {
      doc.text(line, startX + col1W + col2W / 2, textStartY + idx * lineH, { align: 'center' });
    });
    subY += sr.height;
  }
  y += denomTotalH;

  // Row 12: DEPOSIT SLIP AVAILABLE? (Y/N)
  drawSimpleRow(
    [{ text: 'DEPOSIT SLIP AVAILABLE? (Y/N)', bold: true, red: true }],
    [data.depositSlipAvailable || 'Y'],
    { rightAlign: 'center', rightBold: true }
  );

  // Row 13: REMARKS (If any)
  drawSimpleRow(
    [{ text: 'REMARKS (If any)' }],
    [data.remarks || ''],
    { rightAlign: 'center' }
  );

  // Row 14: Distributor Name
  drawSimpleRow(
    [{ text: 'Distributor Name', bold: true, red: true }],
    [data.distributorName || ''],
    { rightAlign: 'center', minHeight: 10 }
  );

  // Row 15: Distributor Lapu number(Not Retailer number)
  drawSimpleRow(
    [{ text: 'Distributor Lapu number(Not Retailer number)', bold: true, red: true }],
    [data.distributorLapu || ''],
    { rightAlign: 'center' }
  );

  // Row 16: TRANSACTION ID(IF RECEIVED IN SMS FROM SENDER AG-AIRBNK)
  // Custom render so "AG-AIRBNK" is bold inline!
  {
    const prefix = 'TRANSACTION ID(IF RECEIVED IN SMS ';
    const line2Prefix = 'FROM SENDER ';
    const line2Bold = 'AG-AIRBNK';
    const line2Suffix = ')';
    doc.setFontSize(10);
    setStyle(false, false);
    const rightWrapped = data.transactionId
      ? (doc.splitTextToSize(data.transactionId, col2W - padX * 2) as string[])
      : [''];
    const rowH = Math.max(11, Math.max(2, rightWrapped.length) * lineH + padY * 2);

    doc.rect(startX, y, col1W, rowH);
    doc.rect(startX + col1W, y, col2W, rowH);

    let textX = startX + padX;
    const line1Y = y + padY + 3.2;
    const line2Y = line1Y + lineH;
    setStyle(false, false);
    doc.text(prefix, textX, line1Y);
    doc.text(line2Prefix, textX, line2Y);
    textX += doc.getTextWidth(line2Prefix);
    setStyle(true, false);
    doc.text(line2Bold, textX, line2Y);
    textX += doc.getTextWidth(line2Bold);
    setStyle(false, false);
    doc.text(line2Suffix, textX, line2Y);

    if (data.transactionId) {
      const blockH = rightWrapped.length * lineH;
      const startTextY = y + (rowH - blockH) / 2 + 3.2;
      rightWrapped.forEach((line, idx) => {
        doc.text(line, startX + col1W + col2W / 2, startTextY + idx * lineH, { align: 'center' });
      });
    }
    y += rowH;
  }

  // Optional Page 2: Deposit Slip Image attachment
  if (data.slipImage && data.includeSlipInPdf !== false && data.slipImage.startsWith('data:image/')) {
    doc.addPage();
    doc.setFont('times', 'bold');
    doc.setFontSize(14);
    doc.setTextColor(0, 0, 0);
    doc.text('DEPOSIT SLIP ATTACHMENT', 105, 18, { align: 'center' });

    doc.setFont('times', 'normal');
    doc.setFontSize(10);
    doc.text(
      `Card: ${data.cardNumber || '-'}   |   CDM ID: ${data.cdmMachineId || '-'}   |   Date: ${formatDepositDateDisplay(data.depositDate) || '-'}   |   Amount: Rs. ${data.depositedAmount || '-'}`,
      105,
      25,
      { align: 'center' }
    );

    const dims = await getImageDimensions(data.slipImage);
    const maxW = 170;
    const maxH = 240;
    const scale = Math.min(maxW / dims.width, maxH / dims.height);
    const imgW = dims.width * scale;
    const imgH = dims.height * scale;
    const imgX = (210 - imgW) / 2;
    const imgY = 33;

    doc.rect(imgX - 1, imgY - 1, imgW + 2, imgH + 2);
    doc.addImage(data.slipImage, detectImageFormat(data.slipImage), imgX, imgY, imgW, imgH);
  }

  return doc;
}
