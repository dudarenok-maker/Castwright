import 'package:castwright/src/ui/waveform_bar.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  late List<String> events;

  Future<void> pumpBar(WidgetTester tester) async {
    events = [];
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: Center(
          child: SizedBox(
            width: 300,
            child: WaveformBar(
              peaks: const [0.2, 0.8, 0.5],
              progress: 0,
              onSeek: (_) => events.add('seek'),
              onScrubStart: () => events.add('start'),
              onScrubEnd: () => events.add('end'),
            ),
          ),
        ),
      ),
    ));
  }

  Future<TestGesture> press(WidgetTester tester) =>
      tester.startGesture(tester.getCenter(find.byType(WaveformBar)));

  // One start first, one end last, and nothing but seeks between them.
  void expectOneScrub({required int seeks}) => expect(
      events, ['start', ...List.filled(seeks, 'seek'), 'end']);

  testWidgets('tap: start, seek, end', (tester) async {
    await pumpBar(tester);
    await tester.tap(find.byType(WaveformBar));
    await tester.pump();
    expectOneScrub(seeks: 1);
  });

  testWidgets('drag: end only after the last update', (tester) async {
    await pumpBar(tester);
    // Held past the press timeout, so the tap-down seeks before the drag wins.
    var g = await press(tester);
    await tester.pump(kPressTimeout);
    await g.moveBy(const Offset(30, 0));
    await g.moveBy(const Offset(10, 0));
    await g.moveBy(const Offset(10, 0));
    await g.up();
    expectOneScrub(seeks: 3);

    // Moved at once: the drag wins before any tap-down.
    events.clear();
    g = await press(tester);
    await g.moveBy(const Offset(30, 0));
    await g.moveBy(const Offset(10, 0));
    await g.moveBy(const Offset(10, 0));
    await g.up();
    expectOneScrub(seeks: 2);
  });

  testWidgets('cancelled drag ends the scrub', (tester) async {
    await pumpBar(tester);
    final g = await press(tester);
    await g.moveBy(const Offset(30, 0));
    await g.moveBy(const Offset(10, 0));
    await g.cancel();
    expectOneScrub(seeks: 1);
  });
}
