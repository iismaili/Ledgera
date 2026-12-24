'use client';

import { useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { AccountSelect } from '../../components/ui/AccountSelect';
import { triggerBrowserDownload } from '../../lib/export-csv';
import { todayIsoDate } from '../../lib/invoice-parser';
import { useWorkspace } from '../../lib/workspace-context';

export default function SettingsPage() {
  const {
    profile,
    accounts,
    updateProfile,
    exportWorkspaceBackup,
    importWorkspaceBackup,
    resetAllData,
  } = useWorkspace();
  const backupInputRef = useRef<HTMLInputElement | null>(null);

  const [companyName, setCompanyName] = useState(profile.companyName);
  const [taxId, setTaxId] = useState(profile.taxId);
  const [userName, setUserName] = useState(profile.userName);
  const [defaultCurrency, setDefaultCurrency] = useState(profile.defaultCurrency);
  const [defaultExpenseAccount, setDefaultExpenseAccount] = useState(profile.defaultExpenseAccount);
  const [defaultPurchaseVatAccount, setDefaultPurchaseVatAccount] = useState(
    profile.defaultPurchaseVatAccount,
  );
  const [defaultVendorAccount, setDefaultVendorAccount] = useState(profile.defaultVendorAccount);
  const [notice, setNotice] = useState<{ tone: 'success' | 'danger'; text: string } | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    updateProfile({
      companyName: companyName.trim() || 'Şirketim',
      taxId: taxId.replace(/\D/g, ''),
      userName: userName.trim() || 'Kullanıcı',
      defaultCurrency,
      defaultExpenseAccount,
      defaultPurchaseVatAccount,
      defaultVendorAccount,
    });
    setNotice({ tone: 'success', text: 'Ayarlar kaydedildi.' });
  }

  function handleDownloadBackup() {
    const json = exportWorkspaceBackup();
    triggerBrowserDownload(
      json,
      `ledgera-yedek-${todayIsoDate()}.json`,
      'application/json;charset=utf-8',
    );
    setNotice({ tone: 'success', text: 'Çalışma alanı yedeği indirildi.' });
  }

  async function handleRestoreBackup(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    const ok = importWorkspaceBackup(text);
    setNotice(
      ok
        ? { tone: 'success', text: 'Yedek başarıyla geri yüklendi.' }
        : { tone: 'danger', text: 'Geçersiz yedek dosyası.' },
    );
    if (backupInputRef.current) backupInputRef.current.value = '';
  }

  return (
    <div className="page-stack">
      <div className="page-header">
        <div className="page-header-copy">
          <h1>Ayarlar</h1>
          <p className="page-subtitle">Şirket bilgileri ve varsayılan muhasebe hesapları.</p>
        </div>
      </div>

      {notice ? (
        <div className={`banner banner-${notice.tone}`} role="status">
          <span>{notice.text}</span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setNotice(null)}
          >
            Kapat
          </button>
        </div>
      ) : null}

      <form onSubmit={handleSubmit} className="card card-pad stack-lg">
        <div className="stack-md">
          <h2>Şirket Bilgileri</h2>
          <div className="three-col-grid">
            <div className="form-field">
              <label htmlFor="set-company" className="form-label">
                Şirket Ünvanı
              </label>
              <input
                id="set-company"
                type="text"
                className="input"
                value={companyName}
                onChange={(e) => setCompanyName(e.target.value)}
              />
            </div>

            <div className="form-field">
              <label htmlFor="set-vkn" className="form-label">
                VKN / TCKN (Alış-Satış tespiti için)
              </label>
              <input
                id="set-vkn"
                type="text"
                inputMode="numeric"
                className="input mono"
                placeholder="10 veya 11 hane"
                value={taxId}
                onChange={(e) => setTaxId(e.target.value)}
              />
            </div>

            <div className="form-field">
              <label htmlFor="set-user" className="form-label">
                Kullanıcı Adı
              </label>
              <input
                id="set-user"
                type="text"
                className="input"
                value={userName}
                onChange={(e) => setUserName(e.target.value)}
              />
            </div>
          </div>
        </div>

        <div className="stack-md">
          <h2>Varsayılan Hesaplar</h2>
          <div className="three-col-grid">
            <div className="form-field">
              <label htmlFor="set-exp" className="form-label">
                Varsayılan Gider Hesabı
              </label>
              <AccountSelect
                id="set-exp"
                value={defaultExpenseAccount}
                accounts={accounts}
                onChange={setDefaultExpenseAccount}
              />
            </div>

            <div className="form-field">
              <label htmlFor="set-vat" className="form-label">
                Varsayılan KDV Hesabı
              </label>
              <AccountSelect
                id="set-vat"
                value={defaultPurchaseVatAccount}
                accounts={accounts}
                onChange={setDefaultPurchaseVatAccount}
              />
            </div>

            <div className="form-field">
              <label htmlFor="set-vendor" className="form-label">
                Varsayılan Cari Hesap
              </label>
              <AccountSelect
                id="set-vendor"
                value={defaultVendorAccount}
                accounts={accounts}
                onChange={setDefaultVendorAccount}
              />
            </div>
          </div>

          <div className="form-field field-narrow">
            <label htmlFor="set-currency" className="form-label">
              Varsayılan Para Birimi
            </label>
            <select
              id="set-currency"
              className="select"
              value={defaultCurrency}
              onChange={(e) => setDefaultCurrency(e.target.value)}
            >
              <option value="TRY">TRY (TL)</option>
              <option value="USD">USD</option>
              <option value="EUR">EUR</option>
            </select>
          </div>
        </div>

        <div className="row-between">
          <div className="row-wrap">
            <button type="button" className="btn btn-secondary" onClick={handleDownloadBackup}>
              Yedek İndir (.json)
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => backupInputRef.current?.click()}
            >
              Yedekten Yükle
            </button>
            <input
              ref={backupInputRef}
              type="file"
              accept=".json,application/json"
              className="visually-hidden"
              onChange={(e) => void handleRestoreBackup(e)}
            />
            {confirmClear ? (
              <div className="row-wrap">
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={() => {
                    void resetAllData();
                    setConfirmClear(false);
                  }}
                >
                  Evet, Temizle
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setConfirmClear(false)}
                >
                  Vazgeç
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="btn btn-danger-outline"
                onClick={() => setConfirmClear(true)}
              >
                Verileri Temizle
              </button>
            )}
          </div>

          <button type="submit" className="btn btn-primary">
            Ayarları Kaydet
          </button>
        </div>
      </form>
    </div>
  );
}
