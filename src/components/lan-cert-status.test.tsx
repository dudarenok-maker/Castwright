import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { LanCertStatus } from './lan-cert-status';
import { api } from '../lib/api';

vi.mock('../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/api')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      getLanCertStatus: vi.fn(),
      regenerateLanCert: vi.fn(),
      getAppInfo: vi.fn(),
    },
  };
});

const status = (over: Partial<import('../lib/api').LanCertStatus> = {}) => ({
  requested: true,
  active: false,
  boundPort: 8443,
  health: 'healthy' as const,
  certHosts: ['127.0.0.1', '192.168.1.42'],
  currentLanIps: ['192.168.1.42'],
  uncoveredIps: [],
  expiresAt: '2099-01-01T00:00:00.000Z',
  ...over,
});

describe('LanCertStatus', () => {
  const appInfo = (container: boolean) =>
    ({ container }) as Awaited<ReturnType<typeof api.getAppInfo>>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getAppInfo).mockResolvedValue(appInfo(false));
  });

  it.each(['missing', 'healthy'] as const)(
    'in a container with LAN off, points to the LAN compose file instead of a button (%s cert)',
    async (health) => {
      vi.mocked(api.getAppInfo).mockResolvedValue(appInfo(true));
      vi.mocked(api.getLanCertStatus).mockResolvedValue(
        status({ requested: false, health, uncoveredIps: ['10.0.0.9'] }),
      );
      render(<LanCertStatus variant="wizard" />);
      expect(await screen.findByTestId('lan-cert-container-off')).toHaveTextContent(
        'docker-compose.lan.yml',
      );
      expect(screen.queryByRole('button')).not.toBeInTheDocument();
      expect(screen.queryByTestId('lan-cert-restart-note')).not.toBeInTheDocument();
      expect(screen.queryByTestId('lan-cert-coverage-hint')).not.toBeInTheDocument();
    },
  );

  it('in a container with LAN off, says where the LAN file comes from and the new address', async () => {
    vi.mocked(api.getAppInfo).mockResolvedValue(appInfo(true));
    vi.mocked(api.getLanCertStatus).mockResolvedValue(status({ requested: false }));
    render(<LanCertStatus variant="admin" />);
    const hint = await screen.findByTestId('lan-cert-container-off');
    expect(hint).toHaveTextContent('download docker-compose.lan.yml');
    expect(hint).toHaveTextContent('"Docker (Linux)" in INSTALL.md');
    expect(hint).toHaveTextContent('Castwright then moves to https://localhost:8443');
    expect([...hint.querySelectorAll('code')].map((c) => c.textContent)).toEqual([
      'docker-compose.lan.yml',
      'docker compose -f docker-compose.yml -f docker-compose.lan.yml up -d',
      'https://localhost:8443',
    ]);
  });

  it.each([
    ['in a container with LAN on', true, true],
    ['outside a container with LAN off', false, false],
  ])('keeps the button %s', async (_name, container, requested) => {
    vi.mocked(api.getAppInfo).mockResolvedValue(appInfo(container));
    vi.mocked(api.getLanCertStatus).mockResolvedValue(status({ requested, health: 'missing' }));
    render(<LanCertStatus variant="admin" />);
    expect(
      await screen.findByRole('button', { name: 'Set up LAN certificate' }),
    ).toBeInTheDocument();
    await waitFor(() => expect(api.getAppInfo).toHaveBeenCalled());
    expect(screen.queryByTestId('lan-cert-container-off')).not.toBeInTheDocument();
  });

  const notSecureText = () =>
    screen.getByText(/The phone must trust/).textContent?.replace(/\s+/g, ' ');

  it.each([
    ['the bound port', { active: true, boundPort: 9443 }, '9443'],
    ['8443 before HTTPS is active', { active: false, boundPort: 8080 }, '8443'],
  ])(
    'in a container, "Not secure" help gives the certificate download address (%s)',
    async (_name, over, port) => {
      vi.mocked(api.getAppInfo).mockResolvedValue(appInfo(true));
      vi.mocked(api.getLanCertStatus).mockResolvedValue(status(over));
      render(<LanCertStatus variant="admin" />);
      await waitFor(() =>
        expect(notSecureText()).toContain(`https://<server>:${port}/cert/root.crt`),
      );
      // Over a tunnel the browser's computer is not the one the phone must reach.
      expect(notSecureText()).toContain(
        'Replace <server> with the network address of the computer running Castwright.',
      );
      expect(notSecureText()).not.toContain('npm run');
    },
  );

  it('outside a container, "Not secure" help keeps the npm command', async () => {
    vi.mocked(api.getLanCertStatus).mockResolvedValue(status({ active: true }));
    render(<LanCertStatus variant="admin" />);
    await screen.findByRole('button');
    await waitFor(() => expect(api.getAppInfo).toHaveBeenCalled());
    expect(notSecureText()).toBe(
      "The phone must trust this computer's local certificate once. Run npm run install:cert-mobile for a QR + per-OS steps (served at /cert/root.crt). The companion app trusts it automatically.",
    );
  });

  it('shows a "restart to apply" note when healthy but not active', async () => {
    vi.mocked(api.getLanCertStatus).mockResolvedValue(status({ health: 'healthy', active: false }));
    render(<LanCertStatus variant="wizard" />);
    expect(await screen.findByTestId('lan-cert-restart-note')).toBeInTheDocument();
  });

  it('shows the coverage hint when uncoveredIps is non-empty', async () => {
    vi.mocked(api.getLanCertStatus).mockResolvedValue(
      status({ health: 'healthy', active: true, uncoveredIps: ['10.0.0.9'] }),
    );
    render(<LanCertStatus variant="admin" />);
    expect(await screen.findByTestId('lan-cert-coverage-hint')).toHaveTextContent('10.0.0.9');
  });

  it('regenerate calls the API then re-fetches status', async () => {
    vi.mocked(api.getLanCertStatus)
      .mockResolvedValueOnce(
        status({ health: 'missing', active: false, certHosts: [], expiresAt: null }),
      )
      .mockResolvedValueOnce(status({ health: 'healthy', active: false }));
    vi.mocked(api.regenerateLanCert).mockResolvedValue({ hosts: ['192.168.1.42'] });
    render(<LanCertStatus variant="wizard" />);
    fireEvent.click(await screen.findByRole('button', { name: /set up|regenerate/i }));
    await waitFor(() => expect(api.regenerateLanCert).toHaveBeenCalled());
    await waitFor(() => expect(api.getLanCertStatus).toHaveBeenCalledTimes(2));
  });

  it('styles the regenerate button as a design-system secondary button (not dimmed/under-weight)', async () => {
    // Regression: the button used `text-ink/70` + no `font-medium` + `border-ink/15`,
    // so on the wizard's bg-white card it read as a washed-out, off-spec control.
    vi.mocked(api.getLanCertStatus).mockResolvedValue(status({ health: 'healthy', active: true }));
    render(<LanCertStatus variant="wizard" />);
    const btn = await screen.findByRole('button', { name: /regenerate/i });
    expect(btn.className).toContain('font-medium');
    expect(btn.className).toContain('text-ink');
    expect(btn.className).not.toContain('text-ink/70');
  });

  it('shows the wiki troubleshooting link on regenerate error', async () => {
    vi.mocked(api.getLanCertStatus).mockResolvedValue(
      status({ health: 'missing', certHosts: [], expiresAt: null }),
    );
    vi.mocked(api.regenerateLanCert).mockRejectedValue(new Error('mkcert not found'));
    render(<LanCertStatus variant="wizard" />);
    fireEvent.click(await screen.findByRole('button', { name: /set up|regenerate/i }));
    expect(await screen.findByRole('link', { name: /troubleshoot/i })).toHaveAttribute(
      'href',
      expect.stringContaining('LAN-HTTPS-Troubleshooting'),
    );
  });

  it('falls back to an "unable to check" state with recourse when the status fetch fails', async () => {
    // A server fault / mid-restart must NOT strand the user on the spinner —
    // the Regenerate button + troubleshooting link stay available.
    vi.mocked(api.getLanCertStatus).mockRejectedValue(new Error('ECONNREFUSED'));
    render(<LanCertStatus variant="wizard" />);
    expect(await screen.findByTestId('lan-cert-unavailable')).toBeInTheDocument();
    expect(screen.queryByTestId('lan-cert-loading')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /set up|regenerate/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /troubleshoot/i })).toBeInTheDocument();
  });
});
