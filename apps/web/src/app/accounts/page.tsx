'use client';

import { useMemo, useState, type FormEvent } from 'react';
import { PlusIcon, SearchIcon, TrashIcon } from '../../components/ui/Icons';
import { StatusBadge } from '../../components/ui/StatusBadge';
import { useWorkspace } from '../../lib/workspace-context';
import type { AccountCategory } from '../../lib/workspace-types';

const CATEGORY_LABELS: Record<AccountCategory, string> = {
  varlik: 'Varlık',
  kaynak: 'Kaynak',
  gelir: 'Gelir',
  gider: 'Gider',
  vergi: 'Vergi / KDV',
};

export default function AccountsPage() {
  const { accounts, addAccount, deleteAccount } = useWorkspace();

  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<'all' | AccountCategory>('all');
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [category, setCategory] = useState<AccountCategory>('gider');
  const [error, setError] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return accounts.filter((acc) => {
      if (categoryFilter !== 'all' && acc.category !== categoryFilter) return false;
      if (!q) return true;
      return acc.code.toLowerCase().includes(q) || acc.name.toLowerCase().includes(q);
    });
  }, [accounts, searchQuery, categoryFilter]);

  function handleAdd(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!code.trim() || !name.trim()) {
      setError('Hesap kodu ve hesap adı zorunludur.');
      return;
    }
    const ok = addAccount({ code: code.trim(), name: name.trim(), category });
    if (!ok) {
      setError('Bu hesap kodu zaten kayıtlı.');
      return;
    }
    setCode('');
    setName('');
    setError(null);
  }

  return (
    <div className="page-stack">
      <div className="page-header">
        <div className="page-header-copy">
          <h1>Hesap Planı</h1>
          <p className="page-subtitle">Tekdüzen Hesap Planı (TDHP) hesap kodları.</p>
        </div>
      </div>

      <section className="card card-pad stack-md" aria-label="Yeni hesap ekle">
        <h2 className="text-base">Yeni Hesap Ekle</h2>
        <form onSubmit={handleAdd} className="three-col-grid">
          <div className="form-field">
            <label htmlFor="acc-code" className="form-label">
              Hesap Kodu
            </label>
            <input
              id="acc-code"
              type="text"
              className="input mono"
              placeholder="Örn. 770.02"
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
          </div>

          <div className="form-field">
            <label htmlFor="acc-name" className="form-label">
              Hesap Adı
            </label>
            <input
              id="acc-name"
              type="text"
              className="input"
              placeholder="Örn. Yazılım ve Sunucu Giderleri"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>

          <div className="form-field">
            <label htmlFor="acc-cat" className="form-label">
              Kategori
            </label>
            <div className="row-wrap">
              <select
                id="acc-cat"
                className="select"
                value={category}
                onChange={(e) => setCategory(e.target.value as AccountCategory)}
              >
                <option value="varlik">Varlık</option>
                <option value="kaynak">Kaynak</option>
                <option value="gelir">Gelir</option>
                <option value="gider">Gider</option>
                <option value="vergi">Vergi / KDV</option>
              </select>
              <button type="submit" className="btn btn-primary">
                <PlusIcon size={15} />
                <span>Ekle</span>
              </button>
            </div>
          </div>
        </form>

        {error ? (
          <div className="banner banner-danger" role="alert">
            <span>{error}</span>
          </div>
        ) : null}
      </section>

      <section className="card" aria-label="Hesap listesi">
        <div className="filter-bar">
          <div className="search-box">
            <span className="search-box-icon">
              <SearchIcon />
            </span>
            <input
              type="search"
              aria-label="Hesap ara"
              className="input input-compact"
              placeholder="Kod veya ad ara"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>

          <select
            aria-label="Kategori filtresi"
            className="select input-compact filter-select"
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value as 'all' | AccountCategory)}
          >
            <option value="all">Kategori: Tümü</option>
            <option value="varlik">Varlık</option>
            <option value="kaynak">Kaynak</option>
            <option value="gelir">Gelir</option>
            <option value="gider">Gider</option>
            <option value="vergi">Vergi / KDV</option>
          </select>
        </div>

        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">Hesap Kodu</th>
                <th scope="col">Hesap Adı</th>
                <th scope="col">Kategori</th>
                <th scope="col" className="text-right">
                  İşlem
                </th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((acc) => (
                <tr key={acc.code}>
                  <th scope="row" className="mono font-medium">
                    {acc.code}
                  </th>
                  <td>{acc.name}</td>
                  <td>
                    <StatusBadge tone="neutral" label={CATEGORY_LABELS[acc.category]} />
                  </td>
                  <td className="text-right">
                    <button
                      type="button"
                      className="btn btn-ghost btn-icon"
                      aria-label={`${acc.code} hesabını sil`}
                      onClick={() => deleteAccount(acc.code)}
                    >
                      <TrashIcon size={14} />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
