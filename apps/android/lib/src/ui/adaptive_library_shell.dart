import 'package:flutter/material.dart';

import '../data/companion_runtime.dart';
import '../domain/pane_split.dart';
import '../domain/window_size.dart';
import 'library_pane.dart';
import 'player_pane.dart';

/// Single-pane vs two-pane switch (app-21). At `expanded` (>=840 dp), the
/// library and a persistent [PlayerPane] share a `Row`; selecting a book
/// updates [activeBook] in place (no route push). Below `expanded`, only the
/// library renders — the caller pushes [PlayerScreen] itself.
///
/// A pane the shell mounts because the window crossed into two-pane shows the
/// active book without activating it; a selection's pane activates (#5393).
class AdaptiveLibraryShell extends StatefulWidget {
  const AdaptiveLibraryShell({
    super.key,
    required this.runtime,
    required this.activeBook,
    required this.libraryPane,
  });

  final CompanionRuntime runtime;
  final ActiveBook activeBook;
  final Widget libraryPane;

  @override
  State<AdaptiveLibraryShell> createState() => _AdaptiveLibraryShellState();
}

class _AdaptiveLibraryShellState extends State<AdaptiveLibraryShell> {
  LibraryLayout? _lastLayout; // the layout the previous build used
  String? _noActivateBookId; // the book a layout crossing re-mounted

  @override
  void initState() {
    super.initState();
    widget.activeBook.addListener(_onSelected);
  }

  @override
  void didUpdateWidget(AdaptiveLibraryShell old) {
    super.didUpdateWidget(old);
    if (old.activeBook != widget.activeBook) {
      old.activeBook.removeListener(_onSelected);
      widget.activeBook.addListener(_onSelected);
    }
  }

  @override
  void dispose() {
    widget.activeBook.removeListener(_onSelected);
    super.dispose();
  }

  /// Any ActiveBook notification is a user's selection: its pane activates.
  void _onSelected() => _noActivateBookId = null;

  @override
  Widget build(BuildContext context) {
    final activeBook = widget.activeBook;
    return LayoutBuilder(builder: (context, constraints) {
      final layout = libraryLayoutFor(windowSizeClassFor(constraints.maxWidth));
      final crossed = layout == LibraryLayout.twoPane &&
          _lastLayout == LibraryLayout.singlePane;
      _lastLayout = layout;
      if (crossed) _noActivateBookId = activeBook.bookId;
      if (layout == LibraryLayout.singlePane) return widget.libraryPane;

      final split = paneSplitForHinge(
          constraints.biggest, MediaQuery.of(context).displayFeatures);
      return Row(
        key: const Key('adaptive-two-pane'),
        children: [
          SizedBox(width: split.leftWidth, child: widget.libraryPane),
          if (split.gutter > 0)
            SizedBox(width: split.gutter)
          else
            const VerticalDivider(width: 1),
          Expanded(
            child: AnimatedBuilder(
              animation: activeBook,
              builder: (_, _) => PlayerPane(
                key: ValueKey(activeBook.bookId),
                runtime: activeBook.bookId == null ? null : widget.runtime,
                bookId: activeBook.bookId,
                title: activeBook.title,
                activateOnMount: activeBook.bookId != _noActivateBookId,
              ),
            ),
          ),
        ],
      );
    });
  }
}
