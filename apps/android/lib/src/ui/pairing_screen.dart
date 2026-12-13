import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';

import '../data/pairing_service.dart';
import '../data/pairing_store.dart';
import '../domain/pairing_qr.dart';
import 'qr_scan_screen.dart';
import '../brand.dart';

/// Manual pairing form (app-2). Enter the server host:port + pairing code +
/// fingerprint tag from the desktop pairing screen; on success the verified
/// connection is persisted and returned. QR scanning fills the fields so the
/// user can review before pairing.
class PairingScreen extends StatefulWidget {
  const PairingScreen(
      {super.key,
      required this.service,
      required this.store,
      this.initialQr,
      this.incomingQr});

  final PairingService service;
  final PairingStore store;

  /// When opened from a deep link, pre-fills the form for review before pairing.
  final PairingQr? initialQr;

  /// Deep links that arrive while this screen is showing; each one re-fills
  /// the form. Owned (and disposed) by the caller.
  final ValueListenable<PairingQr?>? incomingQr;

  @override
  State<PairingScreen> createState() => _PairingScreenState();
}

class _PairingScreenState extends State<PairingScreen> {
  final _host = TextEditingController();
  final _code = TextEditingController();
  final _fpTag = TextEditingController();
  bool _busy = false;
  String? _error;

  /// The deep-link QR currently filling the form (drives the confirm banner and
  /// the read-only host).
  PairingQr? _linkQr;

  /// A link that arrived mid-request: held so the form stays fixed under the
  /// in-flight pair, then applied once it ends (unless it paired).
  PairingQr? _heldQr;

  @override
  void initState() {
    super.initState();
    // The caller seeds incomingQr before the route is built, so a link that
    // lands in that gap is not lost; initialQr covers a caller that does not.
    final qr = widget.incomingQr?.value ?? widget.initialQr;
    if (qr != null) _applyLink(qr);
    widget.incomingQr?.addListener(_onIncomingQr);
  }

  void _applyLink(PairingQr qr) {
    _linkQr = qr;
    _host.text = qr.hostPort;
    _code.text = qr.code;
    _fpTag.text = qr.fpTag;
    _error = null;
  }

  void _onIncomingQr() {
    final qr = widget.incomingQr?.value;
    if (qr == null) return;
    // The same link re-delivered (getInitialLink then uriLinkStream can both
    // surface one launch URI) is a no-op only while the form still holds it;
    // after a scan or an edit moved the form off it, it applies again. Mid-
    // flight the form is what is in flight, so the same test covers that.
    if (_formHolds(qr)) return;
    if (_busy) {
      _heldQr = qr;
      return;
    }
    setState(() => _applyLink(qr));
  }

  bool _formHolds(PairingQr qr) =>
      _host.text.trim() == qr.hostPort &&
      _code.text.trim() == qr.code &&
      _fpTag.text.trim() == qr.fpTag;

  @override
  void dispose() {
    widget.incomingQr?.removeListener(_onIncomingQr);
    _host.dispose();
    _code.dispose();
    _fpTag.dispose();
    super.dispose();
  }

  Future<void> _pair() async {
    var paired = false;
    // The route this request belongs to. PopScope blocks back, but a programmatic pop, a route
    // pushed on top can still take it away (a deep link mid-request is held in _heldQr, it never
    // pushes a screen); `mounted` alone stays true through the exit transition, so a late result
    // would save and pop someone else's route.
    final route = ModalRoute.of(context);
    bool stillOurs() => mounted && (route?.isCurrent ?? true);
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final qr = PairingQr.checked(
          _host.text.trim(), _code.text.trim(), _fpTag.text.trim());
      final conn = await widget.service.pair(qr, label: 'Companion');
      if (!stillOurs()) return;
      final stamped =
          conn.server.copyWith(pairedAt: DateTime.now().toIso8601String());
      await widget.store.save(stamped);
      await widget.store.saveCaPem(conn.caPem);
      paired = true;
      if (mounted && (route?.isCurrent ?? true)) Navigator.of(context).pop(stamped);
    } on PairingException catch (e) {
      if (mounted) setState(() => _error = e.message);
    } on FormatException catch (e) {
      if (mounted) setState(() => _error = e.message);
    } finally {
      final held = _heldQr;
      _heldQr = null;
      if (mounted) {
        setState(() {
          _busy = false;
          if (held != null && !paired) _applyLink(held);
        });
      }
    }
  }

  /// Open the camera scanner; on a valid pairing QR, fill the form fields so
  /// the user can review before pairing.
  Future<void> _scan() async {
    final qr = await Navigator.of(context).push<PairingQr>(
      MaterialPageRoute(builder: (_) => const QrScanScreen()),
    );
    if (qr != null && mounted) {
      // The in-app scanner is the trusted path: fill the fields, but drop the
      // deep-link banner and read-only host so a wrong host stays correctable.
      setState(() {
        _applyLink(qr);
        _linkQr = null;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    // #5616: back is blocked for the whole pair request, because the desktop redeems the code
    // during it and leaving mid-way would orphan a device there. It works again once the
    // request succeeds or fails.
    return PopScope(
      canPop: !_busy,
      child: Scaffold(
        appBar: AppBar(title: const Text('Pair a device')),
        body: Padding(
          padding: const EdgeInsets.all(16),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Padding(
                padding: const EdgeInsets.only(bottom: 12),
                child: Text(
                  brandTaglineShort,
                  key: const Key('pair-tagline'),
                  style: Theme.of(context).textTheme.bodySmall?.copyWith(
                        color: Theme.of(context).colorScheme.onSurfaceVariant,
                      ),
                ),
              ),
              if (_linkQr != null)
                Container(
                  key: const Key('pair-host-banner'),
                  margin: const EdgeInsets.only(bottom: 12),
                  padding: const EdgeInsets.all(12),
                  decoration: BoxDecoration(
                    color: Theme.of(context).colorScheme.secondaryContainer,
                    borderRadius: BorderRadius.circular(8),
                  ),
                  child: Text(
                    'Pairing with ${_linkQr!.hostPort} — confirm this is your computer before continuing.',
                    style: Theme.of(context).textTheme.bodyMedium,
                  ),
                ),
              const Text('Scan the pairing QR shown on the desktop, or enter the '
                  'details manually.'),
              const SizedBox(height: 12),
              OutlinedButton.icon(
                key: const Key('scan-qr'),
                onPressed: _busy ? null : _scan,
                icon: const Icon(Icons.qr_code_scanner),
                label: const Text('Scan QR'),
              ),
              const SizedBox(height: 12),
              TextField(
                  key: const Key('field-host'),
                  controller: _host,
                  readOnly: _linkQr != null,
                  decoration:
                      const InputDecoration(labelText: 'Server (host:port)')),
              TextField(
                  key: const Key('field-code'),
                  controller: _code,
                  decoration: const InputDecoration(labelText: 'Pairing code')),
              TextField(
                  key: const Key('field-fptag'),
                  controller: _fpTag,
                  decoration:
                      const InputDecoration(labelText: 'Fingerprint tag')),
              const SizedBox(height: 16),
              if (_error != null)
                Padding(
                  padding: const EdgeInsets.only(bottom: 12),
                  child: Text(
                    _error!,
                    key: const Key('pair-error'),
                    style: TextStyle(color: Theme.of(context).colorScheme.error),
                  ),
                ),
              FilledButton(
                onPressed: _busy ? null : _pair,
                child: Text(_busy ? 'Pairing…' : 'Pair'),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
