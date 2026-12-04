import { useState } from 'react';
import { Search, CheckCircle2, ShieldCheck, Cpu } from 'lucide-react';

// 🛠️ الرابط ديال Cloudflare Worker ديالك
const SELF_TEST_API_URL = (import.meta.env.VITE_SELF_TEST_API_URL || 'https://luckyfish-self-test-cloud.yakusage007.workers.dev').replace(/\/$/, '');

export default function SelfTestPage() {
  const [startHex, setStartHex] = useState('1');
  const [endHex, setEndHex] = useState('100000');
  const [scanning, setScanning] = useState(false);
  const [scanMessage, setScanMessage] = useState('Ready to scan the database with Plutus engine.');
  const [matchResult, setMatchResult] = useState<any>(null);

  const startDatabaseScan = async () => {
    setScanning(true);
    setMatchResult(null);
    setScanMessage('Fetching addresses from database...');

    try {
      // 1. جلب العناوين من الـ API ديال Vercel
      const dbRes = await fetch('/api/get-all-addresses');
      const dbData = await dbRes.json();
      
      if (!dbData.addresses || dbData.addresses.length === 0) {
        throw new Error('Database is empty. Run /api/seed first.');
      }

      setScanMessage(`Found ${dbData.addresses.length} addresses. Sending to Cloudflare for Plutus scan...`);

      // 2. إرسال الطلب للـ Cloudflare Worker (بـ POST باش ما يطيحش)
      const workerUrl = `${SELF_TEST_API_URL}/api/scan`;
      const workerRes = await fetch(workerUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          start: startHex,
          end: endHex,
          addresses: dbData.addresses
        })
      });
      
      const workerData = await workerRes.json();

      if (!workerData.success) {
        throw new Error(workerData.error || 'Worker failed.');
      }

      if (workerData.match) {
        setMatchResult(workerData.match);
        setScanMessage('🎯 MATCH FOUND! Private key extracted successfully.');
      } else {
        setScanMessage('Scan completed. No match found in the database for this range.');
      }

    } catch (error: any) {
      setScanMessage(`Scan Error: ${error.message}`);
    } finally {
      setScanning(false);
    }
  };

  return (
    <main className="page-wrap">
      <section className="intro">
        <div className="eyebrow">Cloudflare Plutus Engine</div>
        <h1>Database Scanner</h1>
        <p className="intro-copy">
          Search a specific range of private keys against the live database using Point Addition.
        </p>
      </section>

      <section className="self-test-page" style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
        
        <div className="panel self-test-panel">
          <div className="section-kicker">
            <span className="step-number">01</span>
            Plutus Database Scanner (Cloudflare)
          </div>
          <p className="subhead">
            Search a specific range of private keys against the live database using Point Addition.
          </p>

          {/* 🛠️ هنا صلحنا الخانات باش ماتخرجش على الشاشة */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '15px', marginTop: '20px' }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '8px', fontSize: '13px', minWidth: 0 }}>
              <span>Start Hex</span>
              <input 
                type="text" 
                value={startHex} 
                onChange={(e) => setStartHex(e.target.value)} 
                disabled={scanning}
                style={{ 
                  padding: '12px', 
                  borderRadius: '8px', 
                  border: '1px solid hsl(var(--border))', 
                  background: 'hsl(var(--background))', 
                  color: 'hsl(var(--foreground))',
                  width: '100%',
                  maxWidth: '100%',
                  boxSizing: 'border-box',
                  wordBreak: 'break-all',
                  overflowWrap: 'anywhere'
                }}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '8px', fontSize: '13px', minWidth: 0 }}>
              <span>End Hex</span>
              <input 
                type="text" 
                value={endHex} 
                onChange={(e) => setEndHex(e.target.value)} 
                disabled={scanning}
                style={{ 
                  padding: '12px', 
                  borderRadius: '8px', 
                  border: '1px solid hsl(var(--border))', 
                  background: 'hsl(var(--background))', 
                  color: 'hsl(var(--foreground))',
                  width: '100%',
                  maxWidth: '100%',
                  boxSizing: 'border-box',
                  wordBreak: 'break-all',
                  overflowWrap: 'anywhere'
                }}
              />
            </label>
          </div>

          <div style={{ marginTop: '20px' }}>
            <button 
              className="small-button" 
              type="button" 
              onClick={startDatabaseScan} 
              disabled={scanning}
              style={{ width: '100%', justifyContent: 'center', padding: '14px', background: scanning ? '#333' : '#e77732', color: '#fff', border: 'none', borderRadius: '8px', fontWeight: 'bold', cursor: 'pointer' }}
            >
              <Search aria-hidden="true" size={18} style={{ marginRight: '8px', display: 'inline' }} />
              {scanning ? 'Scanning via Cloudflare...' : 'Start Database Scan'}
            </button>
          </div>

          <p role="status" className="subhead" style={{ marginTop: '15px', fontWeight: 'bold', color: '#ffbd72' }}>
            {scanMessage}
          </p>

          {matchResult && (
            <div style={{ marginTop: '15px', padding: '16px', border: '2px solid #4ade80', borderRadius: '10px', background: 'rgba(74, 222, 128, 0.1)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: '#4ade80', fontWeight: 'bold', marginBottom: '10px' }}>
                <CheckCircle2 size={20} />
                MATCH FOUND!
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', fontSize: '13px' }}>
                <div><strong>Address:</strong> <br/><code style={{ wordBreak: 'break-all' }}>{matchResult.address}</code></div>
                <div><strong>Private Key (Hex):</strong> <br/><code style={{ wordBreak: 'break-all', color: '#ffbd72' }}>{matchResult.privateKeyHex}</code></div>
                <div><strong>Private Key (WIF):</strong> <br/><code style={{ wordBreak: 'break-all', color: '#ffbd72' }}>{matchResult.privateKeyWif}</code></div>
              </div>
            </div>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', fontSize: '12px', color: 'hsl(var(--muted-foreground))' }}>
          <ShieldCheck size={16} />
          <span>
            Keys are generated locally. Cloudflare Worker uses Point Addition for fast database comparison. No private keys are sent or saved to any server.
          </span>
        </div>
      </section>
    </main>
  );
  }
