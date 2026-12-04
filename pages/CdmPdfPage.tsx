import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Capacitor } from '@capacitor/core';
import { Camera, CameraResultType, CameraSource } from '@capacitor/camera';
import { ArrowLeftIcon } from '../components/icons/ArrowLeftIcon';
import { DocumentArrowDownIcon } from '../components/icons/DocumentArrowDownIcon';
import { ShareIcon } from '../components/icons/ShareIcon';
import SimpleCropper from '../components/SimpleCropper';
import Toast from '../components/Toast';
import {
  CdmDisputeFormData,
  formatDepositDateDisplay,
  generateCdmDisputePdf,
} from '../utils/cdmDisputePdf';

const CDM_DEFAULTS_KEY = 'ali_cdm_pdf_defaults_v1';

const getTodayIso = () => {
  const d = new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
};

const getNowTime = () => {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
};

const readSavedDefaults = (): { distributorName: string; distributorLapu: string; cardNumber: string } => {
  try {
    const raw = localStorage.getItem(CDM_DEFAULTS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        distributorName: typeof parsed.distributorName === 'string' && parsed.distributorName ? parsed.distributorName : 'Ali Enterprises',
        distributorLapu: typeof parsed.distributorLapu === 'string' && parsed.distributorLapu ? parsed.distributorLapu : '9675992775',
        cardNumber: typeof parsed.cardNumber === 'string' ? parsed.cardNumber : '',
      };
    }
  } catch {}
  return {
    distributorName: 'Ali Enterprises',
    distributorLapu: '9675992775',
    cardNumber: '',
  };
};

const CdmPdfPage: React.FC = () => {
  const navigate = useNavigate();
  const savedDefaults = useMemo(readSavedDefaults, []);

  const initialTime = useMemo(getNowTime, []);

  const [accountName, setAccountName] = useState('AIRTEL PAYMENTS BANK\n(CORP CODE - 6306)');
  const [depositMode, setDepositMode] = useState('CASH');
  const [cardNumber, setCardNumber] = useState(savedDefaults.cardNumber);
  const [depositDate, setDepositDate] = useState(getTodayIso);
  const [depositTime, setDepositTime] = useState(initialTime);
  const [exactDepositTime, setExactDepositTime] = useState(initialTime);
  const [exactTimeManual, setExactTimeManual] = useState(false);

  const [cdmMachineId, setCdmMachineId] = useState('');
  const [complaintNumber, setComplaintNumber] = useState('');

  const [denom2000, setDenom2000] = useState('');
  const [denom500, setDenom500] = useState('');
  const [denom200, setDenom200] = useState('');
  const [denom100, setDenom100] = useState('');

  const [depositedAmount, setDepositedAmount] = useState('');
  const [amountManual, setAmountManual] = useState(false);
  const [disputedAmount, setDisputedAmount] = useState('');
  const [disputedManual, setDisputedManual] = useState(false);

  const [depositSlipAvailable, setDepositSlipAvailable] = useState<'Y' | 'N'>('Y');
  const [slipImage, setSlipImage] = useState<string | null>(null);
  const [includeSlipInPdf, setIncludeSlipInPdf] = useState(true);
  const [imageToCrop, setImageToCrop] = useState<string | null>(null);

  const [remarks, setRemarks] = useState('');
  const [distributorName, setDistributorName] = useState(savedDefaults.distributorName);
  const [distributorLapu, setDistributorLapu] = useState(savedDefaults.distributorLapu);
  const [transactionId, setTransactionId] = useState('');

  const [showPreview, setShowPreview] = useState(false);
  const [isGenerating, setIsGenerating] = useState(false);
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' } | null>(null);

  const denomCalculatedTotal = useMemo(() => {
    const c2000 = parseInt(denom2000 || '0', 10) || 0;
    const c500 = parseInt(denom500 || '0', 10) || 0;
    const c200 = parseInt(denom200 || '0', 10) || 0;
    const c100 = parseInt(denom100 || '0', 10) || 0;
    return c2000 * 2000 + c500 * 500 + c200 * 200 + c100 * 100;
  }, [denom2000, denom500, denom200, denom100]);

  useEffect(() => {
    if (!amountManual && denomCalculatedTotal > 0) {
      const val = String(denomCalculatedTotal);
      setDepositedAmount(val);
      if (!disputedManual) {
        setDisputedAmount(val);
      }
    } else if (!amountManual && denomCalculatedTotal === 0) {
      setDepositedAmount('');
      if (!disputedManual) {
        setDisputedAmount('');
      }
    }
  }, [denomCalculatedTotal, amountManual, disputedManual]);

  useEffect(() => {
    try {
      localStorage.setItem(
        CDM_DEFAULTS_KEY,
        JSON.stringify({ distributorName, distributorLapu, cardNumber })
      );
    } catch {}
  }, [distributorName, distributorLapu, cardNumber]);

  const formData: CdmDisputeFormData = useMemo(
    () => ({
      accountName,
      depositMode,
      cardNumber,
      depositDate,
      depositTime,
      exactDepositTime,
      cdmMachineId,
      complaintNumber,
      depositedAmount,
      disputedAmount,
      denom2000,
      denom500,
      denom200,
      denom100,
      depositSlipAvailable,
      remarks,
      distributorName,
      distributorLapu,
      transactionId,
      slipImage,
      includeSlipInPdf,
    }),
    [
      accountName,
      depositMode,
      cardNumber,
      depositDate,
      depositTime,
      exactDepositTime,
      cdmMachineId,
      complaintNumber,
      depositedAmount,
      disputedAmount,
      denom2000,
      denom500,
      denom200,
      denom100,
      depositSlipAvailable,
      remarks,
      distributorName,
      distributorLapu,
      transactionId,
      slipImage,
      includeSlipInPdf,
    ]
  );

  const buildPdfFileName = () => {
    const cleanId = (cdmMachineId || 'CDM').replace(/[^A-Za-z0-9_-]/g, '');
    const cleanDate = formatDepositDateDisplay(depositDate).replace(/\//g, '-') || 'date';
    return `Axis_CDM_${cleanId}_${cleanDate}.pdf`;
  };

  const blobToBase64 = (blob: Blob): Promise<string> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const res = reader.result as string;
        resolve(res.split(',')[1] || '');
      };
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });

  const handleDownloadPdf = async () => {
    setIsGenerating(true);
    try {
      const doc = await generateCdmDisputePdf(formData);
      const fileName = buildPdfFileName();

      if (Capacitor.isNativePlatform()) {
        const { Filesystem, Directory } = await import('@capacitor/filesystem');
        const { Share } = await import('@capacitor/share');
        const pdfBlob = doc.output('blob');
        const base64data = await blobToBase64(pdfBlob);

        try {
          const savedFile = await Filesystem.writeFile({
            path: fileName,
            data: base64data,
            directory: Directory.Documents,
          });
          setToast({ message: `Saved PDF to Documents/${fileName}`, type: 'success' });
          // Also offer share/open on Android so user can view immediately
          await Share.share({
            title: fileName,
            text: `Axis Bank CDM Dispute PDF (${cdmMachineId || 'CDM'})`,
            files: [savedFile.uri],
            dialogTitle: 'Open or Save CDM PDF',
          }).catch(() => {});
        } catch {
          const cachedFile = await Filesystem.writeFile({
            path: fileName,
            data: base64data,
            directory: Directory.Cache,
          });
          await Share.share({
            title: fileName,
            text: `Axis Bank CDM Dispute PDF (${cdmMachineId || 'CDM'})`,
            files: [cachedFile.uri],
            dialogTitle: 'Save or Share CDM PDF',
          });
          setToast({ message: `PDF generated: ${fileName}`, type: 'success' });
        }
      } else {
        doc.save(fileName);
        setToast({ message: `Downloaded ${fileName}`, type: 'success' });
      }
    } catch (err: any) {
      console.error('CDM PDF generation error:', err);
      setToast({ message: err?.message || 'Failed to generate PDF.', type: 'error' });
    } finally {
      setIsGenerating(false);
    }
  };

  const handleSharePdf = async () => {
    setIsGenerating(true);
    try {
      const doc = await generateCdmDisputePdf(formData);
      const fileName = buildPdfFileName();
      const pdfBlob = doc.output('blob');

      if (Capacitor.isNativePlatform()) {
        const { Filesystem, Directory } = await import('@capacitor/filesystem');
        const { Share } = await import('@capacitor/share');
        const base64data = await blobToBase64(pdfBlob);

        const savedFile = await Filesystem.writeFile({
          path: fileName,
          data: base64data,
          directory: Directory.Cache,
        });

        await Share.share({
          title: fileName,
          text: `Axis Bank CDM Dispute PDF - ${cdmMachineId || 'CDM'}`,
          files: [savedFile.uri],
          dialogTitle: 'Share CDM Dispute PDF',
        });
      } else {
        const file = new File([pdfBlob], fileName, { type: 'application/pdf' });
        if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
          await navigator.share({
            title: fileName,
            text: `Axis Bank CDM Dispute PDF`,
            files: [file],
          });
        } else {
          doc.save(fileName);
          setToast({ message: `Downloaded ${fileName}`, type: 'success' });
        }
      }
    } catch (err: any) {
      console.error('CDM PDF share error:', err);
      setToast({ message: err?.message || 'Failed to share PDF.', type: 'error' });
    } finally {
      setIsGenerating(false);
    }
  };

  const handleSlipFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      const reader = new FileReader();
      reader.onload = (event) => {
        const result = event.target?.result as string;
        if (result.startsWith('data:image/')) {
          setImageToCrop(result);
        } else {
          setToast({ message: 'Please upload a photo/image of the deposit slip.', type: 'error' });
        }
      };
      reader.readAsDataURL(file);
    }
    e.target.value = '';
  };

  const handleSlipCapture = async () => {
    if (Capacitor.isNativePlatform()) {
      try {
        const image = await Camera.getPhoto({
          quality: 60,
          resultType: CameraResultType.DataUrl,
          source: CameraSource.Prompt,
          width: 1200,
          height: 1200,
          allowEditing: false,
        });
        if (image.dataUrl) {
          setImageToCrop(image.dataUrl);
        }
      } catch {
        document.getElementById('cdm-slip-upload')?.click();
      }
    } else {
      document.getElementById('cdm-slip-upload')?.click();
    }
  };

  const handleCropSave = (croppedDataUrl: string) => {
    setSlipImage(croppedDataUrl);
    setDepositSlipAvailable('Y');
    setIncludeSlipInPdf(true);
    setImageToCrop(null);
  };

  const handleReset = () => {
    const nowTime = getNowTime();
    setCdmMachineId('');
    setComplaintNumber('');
    setDenom2000('');
    setDenom500('');
    setDenom200('');
    setDenom100('');
    setDepositedAmount('');
    setDisputedAmount('');
    setAmountManual(false);
    setDisputedManual(false);
    setDepositSlipAvailable('Y');
    setSlipImage(null);
    setRemarks('');
    setTransactionId('');
    setDepositDate(getTodayIso());
    setDepositTime(nowTime);
    setExactDepositTime(nowTime);
    setExactTimeManual(false);
  };

  const inputStyle: React.CSSProperties = {
    background: '#F5F7FF',
    border: '1.5px solid #E0E7FF',
    color: '#1E1B4B',
  };

  return (
    <div className="max-w-3xl mx-auto px-3 sm:px-4 pb-36 md:pb-12 space-y-5">
      {/* Header */}
      <div className="pt-4 flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <button
            onClick={() => navigate(-1)}
            className="p-2 rounded-xl active:scale-95 transition-all flex-shrink-0"
            style={{ background: 'white', border: '1px solid #E0E7FF', color: '#6366F1' }}
            aria-label="Go back"
          >
            <ArrowLeftIcon className="h-5 w-5" />
          </button>
          <div className="min-w-0">
            <h1 className="text-xl sm:text-2xl font-black tracking-tight truncate" style={{ color: '#1E1B4B' }}>
              Axis CDM Dispute PDF
            </h1>
            <p className="text-[10px] font-black uppercase tracking-widest mt-0.5 truncate" style={{ color: '#9CA3AF' }}>
              Airtel Payments Bank • Corp Code 6306
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={handleReset}
          className="px-3 py-2 rounded-xl text-[10px] font-black uppercase tracking-widest active:scale-95 transition-all flex-shrink-0"
          style={{ background: '#FFF1F2', border: '1px solid #FECDD3', color: '#E11D48' }}
        >
          Reset
        </button>
      </div>

      {/* Mode Toggle: Form / Preview */}
      <div className="grid grid-cols-2 gap-2 p-1.5 rounded-2xl" style={{ background: 'white', border: '1px solid #E0E7FF' }}>
        <button
          type="button"
          onClick={() => setShowPreview(false)}
          className="py-2.5 rounded-xl text-xs font-black uppercase tracking-widest transition-all"
          style={!showPreview ? { background: 'linear-gradient(135deg,#6366F1,#4F46E5)', color: 'white' } : { color: '#6B7280' }}
        >
          Edit Details
        </button>
        <button
          type="button"
          onClick={() => setShowPreview(true)}
          className="py-2.5 rounded-xl text-xs font-black uppercase tracking-widest transition-all"
          style={showPreview ? { background: 'linear-gradient(135deg,#6366F1,#4F46E5)', color: 'white' } : { color: '#6B7280' }}
        >
          PDF Format Preview
        </button>
      </div>

      {!showPreview ? (
        <div className="space-y-4">
          {/* Card, CDM ID, Date & Time */}
          <section className="rounded-3xl p-5 space-y-4" style={{ background: 'white', border: '1px solid #E0E7FF', boxShadow: '0 4px 16px rgba(99,102,241,0.06)' }}>
            <h2 className="text-[10px] font-black uppercase tracking-widest" style={{ color: '#6366F1' }}>
              Card &amp; ATM / CDM Details
            </h2>

            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-[10px] font-black uppercase tracking-widest text-rose-600">
                  16 Digit CDM Card Number
                </label>
                <button
                  type="button"
                  onClick={() => setCardNumber('5046430000000000')}
                  className="text-[9px] font-black uppercase tracking-wider px-2 py-0.5 rounded-lg"
                  style={{ background: '#EEF2FF', color: '#4F46E5' }}
                >
                  Use Client+Agent ID
                </button>
              </div>
              <input
                type="text"
                value={cardNumber}
                onChange={(e) => setCardNumber(e.target.value)}
                placeholder="e.g. 5046430003350505-"
                style={inputStyle}
                className="w-full px-4 py-3 rounded-xl text-sm font-bold focus:outline-none focus:ring-2 focus:ring-indigo-400"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[10px] font-black uppercase tracking-widest text-rose-600 mb-1">
                  CDM / Machine ID (ATM ID)
                </label>
                <input
                  type="text"
                  value={cdmMachineId}
                  onChange={(e) => setCdmMachineId(e.target.value.toUpperCase())}
                  placeholder="e.g. 0CPRH79503"
                  style={inputStyle}
                  className="w-full px-4 py-3 rounded-xl text-sm font-bold uppercase focus:outline-none focus:ring-2 focus:ring-indigo-400"
                />
              </div>

              <div>
                <label className="block text-[10px] font-black uppercase tracking-widest text-rose-600 mb-1">
                  Date of Deposit
                </label>
                <input
                  type="date"
                  value={depositDate}
                  onChange={(e) => setDepositDate(e.target.value)}
                  style={inputStyle}
                  className="w-full px-4 py-3 rounded-xl text-sm font-bold focus:outline-none focus:ring-2 focus:ring-indigo-400"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[10px] font-black uppercase tracking-widest text-rose-600 mb-1">
                  Select Time of Deposit
                </label>
                <input
                  type="text"
                  value={depositTime}
                  onChange={(e) => {
                    setDepositTime(e.target.value);
                    if (!exactTimeManual) setExactDepositTime(e.target.value);
                  }}
                  placeholder="e.g. 14:00:27 or 2.30 to 3.30 PM"
                  style={inputStyle}
                  className="w-full px-4 py-3 rounded-xl text-sm font-bold focus:outline-none focus:ring-2 focus:ring-indigo-400"
                />
              </div>

              <div>
                <label className="block text-[10px] font-black uppercase tracking-widest mb-1" style={{ color: '#4B5563' }}>
                  Exact Deposit Time (If Known)
                </label>
                <input
                  type="text"
                  value={exactDepositTime}
                  onChange={(e) => {
                    setExactTimeManual(true);
                    setExactDepositTime(e.target.value);
                  }}
                  placeholder="e.g. 14:00:27"
                  style={inputStyle}
                  className="w-full px-4 py-3 rounded-xl text-sm font-bold focus:outline-none focus:ring-2 focus:ring-indigo-400"
                />
              </div>
            </div>
          </section>

          {/* Denomination & Amount */}
          <section className="rounded-3xl p-5 space-y-4" style={{ background: 'white', border: '1px solid #E0E7FF', boxShadow: '0 4px 16px rgba(99,102,241,0.06)' }}>
            <div className="flex items-center justify-between">
              <h2 className="text-[10px] font-black uppercase tracking-widest" style={{ color: '#6366F1' }}>
                Denomination &amp; Amount
              </h2>
              <span className="text-xs font-black px-3 py-1 rounded-full" style={{ background: '#EEF2FF', color: '#4F46E5' }}>
                Calc: ₹{denomCalculatedTotal.toLocaleString('en-IN')}
              </span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {[
                { label: '₹2000 ×', denom: 2000, value: denom2000, setter: setDenom2000 },
                { label: '₹500 ×', denom: 500, value: denom500, setter: setDenom500 },
                { label: '₹200 ×', denom: 200, value: denom200, setter: setDenom200 },
                { label: '₹100 ×', denom: 100, value: denom100, setter: setDenom100 },
              ].map((item) => {
                const count = parseInt(item.value || '0', 10) || 0;
                return (
                  <div key={item.denom} className="p-3 rounded-2xl" style={{ background: '#F5F7FF', border: '1px solid #E0E7FF' }}>
                    <label className="block text-[11px] font-black mb-1" style={{ color: '#1E1B4B' }}>
                      {item.label} Notes
                    </label>
                    <input
                      type="number"
                      inputMode="numeric"
                      min="0"
                      placeholder="0"
                      value={item.value}
                      onChange={(e) => {
                        setAmountManual(false);
                        item.setter(e.target.value.replace(/[^0-9]/g, ''));
                      }}
                      className="w-full px-3 py-2 rounded-xl text-sm font-black text-center bg-white border border-indigo-100 focus:outline-none focus:ring-2 focus:ring-indigo-400"
                    />
                    <p className="text-[10px] font-bold text-right mt-1" style={{ color: '#6B7280' }}>
                      = ₹{(count * item.denom).toLocaleString('en-IN')}
                    </p>
                  </div>
                );
              })}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-[10px] font-black uppercase tracking-widest" style={{ color: '#4B5563' }}>
                    Deposited Amount (Rs.)
                  </label>
                  {amountManual && denomCalculatedTotal > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setAmountManual(false);
                        setDepositedAmount(String(denomCalculatedTotal));
                      }}
                      className="text-[9px] font-black uppercase text-indigo-600"
                    >
                      Auto from notes
                    </button>
                  )}
                </div>
                <input
                  type="number"
                  inputMode="numeric"
                  value={depositedAmount}
                  onChange={(e) => {
                    setAmountManual(true);
                    setDepositedAmount(e.target.value);
                    if (!disputedManual) setDisputedAmount(e.target.value);
                  }}
                  placeholder="e.g. 100000"
                  style={inputStyle}
                  className="w-full px-4 py-3 rounded-xl text-sm font-black focus:outline-none focus:ring-2 focus:ring-indigo-400"
                />
              </div>

              <div>
                <label className="block text-[10px] font-black uppercase tracking-widest mb-1" style={{ color: '#4B5563' }}>
                  Disputed Amount (Rs.)
                </label>
                <input
                  type="number"
                  inputMode="numeric"
                  value={disputedAmount}
                  onChange={(e) => {
                    setDisputedManual(true);
                    setDisputedAmount(e.target.value);
                  }}
                  placeholder="e.g. 100000"
                  style={inputStyle}
                  className="w-full px-4 py-3 rounded-xl text-sm font-black focus:outline-none focus:ring-2 focus:ring-indigo-400"
                />
              </div>
            </div>
          </section>

          {/* Slip Available & Slip Photo Upload */}
          <section className="rounded-3xl p-5 space-y-4" style={{ background: 'white', border: '1px solid #E0E7FF', boxShadow: '0 4px 16px rgba(99,102,241,0.06)' }}>
            <h2 className="text-[10px] font-black uppercase tracking-widest" style={{ color: '#6366F1' }}>
              Deposit Slip &amp; Attachment
            </h2>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="text-xs font-black uppercase tracking-wider text-rose-600">
                  Deposit Slip Available? (Y/N)
                </p>
                <p className="text-[11px] font-semibold" style={{ color: '#6B7280' }}>
                  Table me Y ya N show hoga
                </p>
              </div>
              <div className="flex gap-2">
                {(['Y', 'N'] as const).map((opt) => (
                  <button
                    key={opt}
                    type="button"
                    onClick={() => setDepositSlipAvailable(opt)}
                    className="px-5 py-2 rounded-xl text-xs font-black uppercase tracking-widest transition-all"
                    style={
                      depositSlipAvailable === opt
                        ? { background: 'linear-gradient(135deg,#6366F1,#4F46E5)', color: 'white' }
                        : { background: '#F5F7FF', border: '1px solid #E0E7FF', color: '#6B7280' }
                    }
                  >
                    {opt === 'Y' ? 'Y (Yes)' : 'N (No)'}
                  </button>
                ))}
              </div>
            </div>

            <div className="pt-2 border-t border-slate-100 space-y-3">
              <input
                type="file"
                id="cdm-slip-upload"
                accept="image/*"
                onChange={handleSlipFileChange}
                className="hidden"
              />
              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={handleSlipCapture}
                  className="px-4 py-2.5 rounded-xl text-xs font-black uppercase tracking-widest transition-all active:scale-95"
                  style={{ background: '#EEF2FF', border: '1px solid #C7D2FE', color: '#4F46E5' }}
                >
                  {slipImage ? 'Change Slip Photo' : 'Upload / Capture Slip Photo'}
                </button>
                {slipImage && (
                  <button
                    type="button"
                    onClick={() => setSlipImage(null)}
                    className="px-3 py-2.5 rounded-xl text-xs font-black uppercase tracking-widest text-rose-600 bg-rose-50 border border-rose-200"
                  >
                    Remove Slip
                  </button>
                )}
              </div>

              {slipImage && (
                <div className="flex items-center gap-4 p-3 rounded-2xl" style={{ background: '#F5F7FF', border: '1px solid #E0E7FF' }}>
                  <img src={slipImage} alt="Deposit slip preview" className="w-16 h-16 object-cover rounded-xl border border-indigo-200" />
                  <label className="flex items-center gap-2 text-xs font-bold cursor-pointer" style={{ color: '#1E1B4B' }}>
                    <input
                      type="checkbox"
                      checked={includeSlipInPdf}
                      onChange={(e) => setIncludeSlipInPdf(e.target.checked)}
                      className="h-4 w-4 rounded text-indigo-600"
                    />
                    Include slip photo on Page 2 of PDF
                  </label>
                </div>
              )}
            </div>
          </section>

          {/* Distributor, Complaint & Remarks */}
          <section className="rounded-3xl p-5 space-y-4" style={{ background: 'white', border: '1px solid #E0E7FF', boxShadow: '0 4px 16px rgba(99,102,241,0.06)' }}>
            <h2 className="text-[10px] font-black uppercase tracking-widest" style={{ color: '#6366F1' }}>
              Distributor &amp; Bank Reference Details
            </h2>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[10px] font-black uppercase tracking-widest text-rose-600 mb-1">
                  Distributor Name
                </label>
                <input
                  type="text"
                  value={distributorName}
                  onChange={(e) => setDistributorName(e.target.value)}
                  placeholder="Ali Enterprises"
                  style={inputStyle}
                  className="w-full px-4 py-3 rounded-xl text-sm font-bold focus:outline-none focus:ring-2 focus:ring-indigo-400"
                />
              </div>

              <div>
                <label className="block text-[10px] font-black uppercase tracking-widest text-rose-600 mb-1">
                  Distributor Lapu Number
                </label>
                <input
                  type="text"
                  value={distributorLapu}
                  onChange={(e) => setDistributorLapu(e.target.value)}
                  placeholder="9675992775"
                  style={inputStyle}
                  className="w-full px-4 py-3 rounded-xl text-sm font-bold focus:outline-none focus:ring-2 focus:ring-indigo-400"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[10px] font-black uppercase tracking-widest text-rose-600 mb-1">
                  Complaint Number (Axis Branch)
                </label>
                <input
                  type="text"
                  value={complaintNumber}
                  onChange={(e) => setComplaintNumber(e.target.value)}
                  placeholder="Optional"
                  style={inputStyle}
                  className="w-full px-4 py-3 rounded-xl text-sm font-bold focus:outline-none focus:ring-2 focus:ring-indigo-400"
                />
              </div>

              <div>
                <label className="block text-[10px] font-black uppercase tracking-widest mb-1" style={{ color: '#4B5563' }}>
                  Transaction ID (AG-AIRBNK SMS)
                </label>
                <input
                  type="text"
                  value={transactionId}
                  onChange={(e) => setTransactionId(e.target.value)}
                  placeholder="Optional"
                  style={inputStyle}
                  className="w-full px-4 py-3 rounded-xl text-sm font-bold focus:outline-none focus:ring-2 focus:ring-indigo-400"
                />
              </div>
            </div>

            <div>
              <label className="block text-[10px] font-black uppercase tracking-widest mb-1" style={{ color: '#4B5563' }}>
                Remarks (If any)
              </label>
              <input
                type="text"
                value={remarks}
                onChange={(e) => setRemarks(e.target.value)}
                placeholder="Optional remarks"
                style={inputStyle}
                className="w-full px-4 py-3 rounded-xl text-sm font-bold focus:outline-none focus:ring-2 focus:ring-indigo-400"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[10px] font-black uppercase tracking-widest mb-1" style={{ color: '#4B5563' }}>
                  Account Name
                </label>
                <textarea
                  rows={2}
                  value={accountName}
                  onChange={(e) => setAccountName(e.target.value)}
                  style={inputStyle}
                  className="w-full px-4 py-2 rounded-xl text-xs font-bold focus:outline-none focus:ring-2 focus:ring-indigo-400"
                />
              </div>
              <div>
                <label className="block text-[10px] font-black uppercase tracking-widest mb-1" style={{ color: '#4B5563' }}>
                  Mode of Deposit in CDM
                </label>
                <input
                  type="text"
                  value={depositMode}
                  onChange={(e) => setDepositMode(e.target.value)}
                  style={inputStyle}
                  className="w-full px-4 py-3 rounded-xl text-sm font-bold focus:outline-none focus:ring-2 focus:ring-indigo-400"
                />
              </div>
            </div>
          </section>
        </div>
      ) : (
        /* Live PDF Format Preview */
        <div className="bg-white p-3 sm:p-6 rounded-2xl shadow-sm overflow-x-auto" style={{ border: '1px solid #E0E7FF' }}>
          <div className="min-w-[540px] max-w-[680px] mx-auto bg-white text-black" style={{ fontFamily: "'Times New Roman', Times, serif", fontSize: '12px', lineHeight: 1.3 }}>
            <table className="w-full border-collapse border border-black">
              <tbody>
                <tr>
                  <td className="border border-black p-1.5 w-1/2 align-top">AXIS BANK CUSTOMER NAME/ACCOUNT NAME</td>
                  <td className="border border-black p-1.5 w-1/2 text-center whitespace-pre-line">{accountName}</td>
                </tr>
                <tr>
                  <td className="border border-black p-1.5">MODE OF DEPOSIT IN CDM</td>
                  <td className="border border-black p-1.5 text-center">{depositMode || 'CASH'}</td>
                </tr>
                <tr>
                  <td className="border border-black p-1.5 align-top">
                    <div className="font-bold text-[#CC0000]">16 DIGIT CDM CARD NUMBER</div>
                    <div>( If Deposited USING CLIENT + AGENT ID, enter as 5046430000000000 )</div>
                  </td>
                  <td className="border border-black p-1.5 text-center align-middle">{cardNumber}</td>
                </tr>
                <tr>
                  <td className="border border-black p-1.5 font-bold text-[#CC0000]">SELECT DATE OF DEPOSIT (dd-mm-yy)</td>
                  <td className="border border-black p-1.5 text-center">{formatDepositDateDisplay(depositDate)}</td>
                </tr>
                <tr>
                  <td className="border border-black p-1.5 align-top">
                    <div className="font-bold text-[#CC0000]">SELECT TIME OF DEPOSIT</div>
                    <div>(If suspected time range is over 30 minutes, enter the range . Eg: 2.30 to 3.30 PM)</div>
                  </td>
                  <td className="border border-black p-1.5 text-center align-middle">{depositTime}</td>
                </tr>
                <tr>
                  <td className="border border-black p-1.5">ENTER THE EXACT DEPOSIT TIME, IF KNOWN(Quoting exact deposit time helps in faster resolution)</td>
                  <td className="border border-black p-1.5 text-center align-middle">{exactDepositTime}</td>
                </tr>
                <tr>
                  <td className="border border-black p-1.5 font-bold text-[#CC0000]">
                    <div>CDM / MACHINE ID</div>
                    <div>(Check from sticker on the machine / ask the Branch)</div>
                  </td>
                  <td className="border border-black p-1.5 text-center font-bold align-middle">{cdmMachineId}</td>
                </tr>
                <tr>
                  <td className="border border-black p-1.5 font-bold text-[#CC0000]">COMPLAINT NUMBER (Received from AXIS Branch)</td>
                  <td className="border border-black p-1.5 text-center align-middle">{complaintNumber}</td>
                </tr>
                <tr>
                  <td className="border border-black p-1.5">DEPOSITED AMOUNT (Rs.)</td>
                  <td className="border border-black p-1.5 text-right">{depositedAmount}</td>
                </tr>
                <tr>
                  <td className="border border-black p-1.5">DISPUTED AMOUNT (Rs.)</td>
                  <td className="border border-black p-1.5 text-right">{disputedAmount}</td>
                </tr>
                <tr>
                  <td rowSpan={5} className="border border-black p-1.5 align-top">
                    <div>DENOMINATION FOR TOTAL DEPOSIT MADE</div>
                    <div className="mt-1">(IF YOU ALSO KNOW DENOMINATION FOR THE DISPUTED AMOUNT, PLS SHARE IT IN REMARKS)</div>
                  </td>
                  <td className="border border-black p-1.5 text-center">
                    DENOMINATION *Notes =<br />Amount (In Rupees)
                  </td>
                </tr>
                <tr>
                  <td className="border border-black py-3 px-1.5 text-center">2000 *{denom2000}</td>
                </tr>
                <tr>
                  <td className="border border-black p-1 text-center">500 *{denom500}</td>
                </tr>
                <tr>
                  <td className="border border-black p-1 text-center">200 *{denom200}</td>
                </tr>
                <tr>
                  <td className="border border-black p-1 text-center">100 *{denom100}</td>
                </tr>
                <tr>
                  <td className="border border-black p-1.5 font-bold text-[#CC0000]">DEPOSIT SLIP AVAILABLE? (Y/N)</td>
                  <td className="border border-black p-1.5 text-center font-bold">{depositSlipAvailable}</td>
                </tr>
                <tr>
                  <td className="border border-black p-1.5">REMARKS (If any)</td>
                  <td className="border border-black p-1.5 text-center">{remarks}</td>
                </tr>
                <tr>
                  <td className="border border-black p-1.5 font-bold text-[#CC0000]">Distributor Name</td>
                  <td className="border border-black p-1.5 text-center">{distributorName}</td>
                </tr>
                <tr>
                  <td className="border border-black p-1.5 font-bold text-[#CC0000]">Distributor Lapu number(Not Retailer number)</td>
                  <td className="border border-black p-1.5 text-center">{distributorLapu}</td>
                </tr>
                <tr>
                  <td className="border border-black p-1.5">
                    TRANSACTION ID(IF RECEIVED IN SMS FROM SENDER <span className="font-bold">AG-AIRBNK</span>)
                  </td>
                  <td className="border border-black p-1.5 text-center align-middle">{transactionId}</td>
                </tr>
              </tbody>
            </table>

            {slipImage && includeSlipInPdf && (
              <div className="mt-6 pt-4 border-t border-dashed border-gray-400 text-center">
                <p className="font-bold mb-2">PAGE 2: DEPOSIT SLIP ATTACHMENT</p>
                <img src={slipImage} alt="Slip preview" className="max-h-72 mx-auto border border-black" />
              </div>
            )}
          </div>
        </div>
      )}

      {/* Action Buttons */}
      <div className="grid grid-cols-2 gap-3 pt-1">
        <button
          type="button"
          onClick={handleDownloadPdf}
          disabled={isGenerating}
          className="flex items-center justify-center gap-2 py-4 rounded-2xl text-white font-black text-xs uppercase tracking-widest active:scale-95 transition-all disabled:opacity-50"
          style={{ background: 'linear-gradient(135deg,#6366F1,#4F46E5)', boxShadow: '0 8px 20px rgba(99,102,241,0.3)' }}
        >
          <DocumentArrowDownIcon className="h-5 w-5" />
          {isGenerating ? 'Generating...' : 'Generate PDF'}
        </button>
        <button
          type="button"
          onClick={handleSharePdf}
          disabled={isGenerating}
          className="flex items-center justify-center gap-2 py-4 rounded-2xl text-white font-black text-xs uppercase tracking-widest active:scale-95 transition-all disabled:opacity-50"
          style={{ background: 'linear-gradient(135deg,#10B981,#059669)', boxShadow: '0 8px 20px rgba(16,185,129,0.3)' }}
        >
          <ShareIcon className="h-5 w-5" />
          {isGenerating ? 'Wait...' : 'Share PDF'}
        </button>
      </div>

      {imageToCrop && (
        <SimpleCropper
          imageSrc={imageToCrop}
          onCropSave={handleCropSave}
          onCancel={() => setImageToCrop(null)}
        />
      )}

      {toast && (
        <Toast message={toast.message} type={toast.type} onClose={() => setToast(null)} />
      )}
    </div>
  );
};

export default CdmPdfPage;
