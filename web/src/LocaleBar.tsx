import { api, type ApiSession, type TaxonomyCatalog } from "./api";

interface Props {
  session: ApiSession;
  catalog: TaxonomyCatalog | null;
  busy: boolean;
  onSession: (s: ApiSession) => void;
  onError: (message: string) => void;
}

/**
 * Session-level listing locale: Vinted domain + listing language (+ currency).
 * Empty = default (language/currency follow the domain). Used for AI drafts, taxonomy labels and listing.
 */
export function LocaleBar({ session, catalog, busy, onSession, onError }: Props) {
  const chosen = session.locale ?? {};
  const resolved = session.resolvedLocale;
  const domains = catalog ? [...catalog.domains, ...catalog.otherDomains] : [{ domain: resolved.domain, language: resolved.language, currency: resolved.currency }];
  const known = domains.some((d) => d.domain === resolved.domain);
  const domainDefault = domains.find((d) => d.domain === resolved.domain)?.language ?? "en";

  const patch = async (locale: { domain?: string | null; language?: string | null; currency?: string | null }) => {
    try {
      onSession((await api.patchSession(session.id, { locale })).session);
    } catch (err) {
      onError((err as Error).message);
    }
  };

  return (
    <div className="group locale" title="Listing locale for this session: the AI writes title/description in this language, and category/size/condition labels use it">
      <span aria-hidden="true">🌍</span>
      <select
          aria-label="Vinted domain"
          value={chosen.domain ?? ""}
          disabled={busy}
          onChange={(e) => void patch({ domain: e.target.value || null })}
        >
          <option value="">Default domain{chosen.domain ? "" : ` (${resolved.domain.replace(/^https:\/\/www\./, "")})`}</option>
          {!known && chosen.domain && <option value={chosen.domain}>{chosen.domain}</option>}
          {catalog?.domains.map((d) => (
            <option key={d.domain} value={d.domain}>
              {d.domain.replace(/^https:\/\/www\./, "")} · {d.language} · {d.currency}
            </option>
          ))}
          {catalog && catalog.otherDomains.length > 0 && (
            <optgroup label="Other domains (English taxonomy labels)">
              {catalog.otherDomains.map((d) => (
                <option key={d.domain} value={d.domain}>
                  {d.domain.replace(/^https:\/\/www\./, "")} · {d.language} · {d.currency}
                </option>
              ))}
            </optgroup>
          )}
      </select>
      <select aria-label="Listing language" value={chosen.language ?? ""} disabled={busy} onChange={(e) => void patch({ language: e.target.value || null })}>
        <option value="">{`Language: auto (${domainDefault})`}</option>
        {(catalog?.languages ?? []).map((l) => (
          <option key={l.code} value={l.code}>
            {l.name} ({l.code})
          </option>
        ))}
      </select>
      <span className="muted small" title="Currency follows the domain">
        {resolved.currency}
        {resolved.taxonomyLanguage !== resolved.language ? ` · labels: ${resolved.taxonomyLanguage}` : ""}
      </span>
    </div>
  );
}
