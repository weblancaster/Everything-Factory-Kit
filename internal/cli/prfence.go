package cli

import "strings"

// lineEndings: CommonMark ends a line at \n, \r\n and a lone \r, and so does GitHub; no other
// character (U+0085, U+2028, a vertical tab, a form feed) does.
var lineEndings = strings.NewReplacer("\r\n", "\n", "\r", "\n")

// fenceRun is a run of backticks or tildes at the start of some text, as far as closeFence cares.
type fenceRun struct {
	char byte // '`' or '~' when the text starts with one, else 0
	run  int  // how many in a row
	bare bool // only spaces and tabs follow the run: all a closing fence may have after it
	tick bool // a backtick follows the run: a backtick fence cannot open on such a line
}

func scanRun(t string) fenceRun {
	if t == "" || (t[0] != '`' && t[0] != '~') {
		return fenceRun{}
	}
	rest := strings.TrimLeft(t, t[:1])
	return fenceRun{t[0], len(t) - len(rest), strings.Trim(rest, " \t") == "", strings.Contains(rest, "`")}
}

// opens: 3 or more, and the info string of a backtick fence holds no backtick.
func (f fenceRun) opens() bool { return f.run >= 3 && (f.char == '~' || !f.tick) }

// closes: a closing fence has the opening one's character, at least its length, and nothing else.
func (f fenceRun) closes(o fenceRun) bool { return f.bare && f.char == o.char && f.run >= o.run }

// listMark is a list marker at the start of a line: a bullet, or up to 9 digits and a dot or a
// bracket, then a space, a tab or the end of the line.
type listMark struct {
	col   int      // where the item's text starts (never less than 2); 0 when the line has no marker
	exact bool     // col is exact: a tab after the marker leaves it unknown (at least col)
	eager bool     // it can start a list straight after a paragraph: a bullet or the number 1, with text
	empty bool     // nothing follows the marker
	first fenceRun // the run the item's text starts with ("- ```sh")
}

// mdLine is what closeFence needs to know about one line of worker markdown.
type mdLine struct {
	indent int      // columns of leading spaces and tabs (a tab goes to the next multiple of 4); -1 on a blank line
	fence  fenceRun // the run right after the indentation
	mark   listMark
	plain  bool // it can only be paragraph text (see paragraphText)
	whole  bool // it is a block by itself: a heading or a thematic break
}

func scanLine(l string) mdLine {
	t := strings.TrimLeft(l, " \t")
	if t == "" {
		return mdLine{indent: -1}
	}
	m := mdLine{fence: scanRun(t)}
	for _, c := range []byte(l[:len(l)-len(t)]) {
		if c == '\t' {
			m.indent += 4 - m.indent%4
		} else {
			m.indent++
		}
	}
	if m.indent <= 3 {
		m.mark = scanMark(t, m.indent)
		m.plain = paragraphText(t, m.fence, m.mark)
		m.whole = heading(t) || thematicBreak(t)
	}
	return m
}

// heading: an ATX heading, 1 to 6 # and then a space, a tab or the end of the line.
func heading(t string) bool {
	n := len(t) - len(strings.TrimLeft(t, "#"))
	return n >= 1 && n <= 6 && (n == len(t) || t[n] == ' ' || t[n] == '\t')
}

// paragraphText: the line starts no block and holds no table cell, so it can only be paragraph text
// (it starts one or continues one).
func paragraphText(t string, run fenceRun, mark listMark) bool {
	if mark.col != 0 || strings.Contains(t, "|") {
		return false
	}
	switch c := t[0]; c {
	case '#', '>', '<': // a heading, a quote, an HTML block
		return false
	case '[': // a link reference or footnote definition
		return !strings.Contains(t, "]:")
	case '`', '~':
		return run.run < 3
	case '-', '+', '*', '_', '=': // a thematic break or a setext underline is only these and spaces
		return strings.Trim(t, string(c)+" \t") != ""
	}
	return true
}

func scanMark(t string, indent int) listMark {
	n := 1
	eager := false
	switch c := t[0]; {
	case c == '-' || c == '+' || c == '*':
		if thematicBreak(t) {
			return listMark{}
		}
		eager = true
	case c >= '0' && c <= '9':
		for n < len(t) && t[n] >= '0' && t[n] <= '9' {
			n++
		}
		if n > 9 || n == len(t) || (t[n] != '.' && t[n] != ')') {
			return listMark{}
		}
		eager = strings.TrimLeft(t[:n], "0") == "1"
		n++
	default:
		return listMark{}
	}
	rest := t[n:]
	if rest != "" && rest[0] != ' ' && rest[0] != '\t' {
		return listMark{}
	}
	text := strings.TrimLeft(rest, " ")
	switch pad := len(rest) - len(text); {
	case strings.Trim(text, " \t") == "":
		return listMark{col: indent + n + 1, exact: true, empty: true}
	case text[0] == '\t':
		return listMark{col: indent + n + 1, eager: eager} // a tab spans 1 to 4 columns: the text starts at col or further right
	case pad <= 4:
		return listMark{col: indent + n + pad, exact: true, eager: eager, first: scanRun(text)}
	}
	return listMark{col: indent + n + 1, exact: true, eager: eager} // 5 or more spaces: the text is indented code, one column after the marker
}

// thematicBreak: three or more of one of - * _ and nothing else but spaces and tabs.
func thematicBreak(t string) bool {
	if t[0] != '-' && t[0] != '*' && t[0] != '_' {
		return false
	}
	n := 0
	for i := 0; i < len(t); i++ {
		switch t[i] {
		case t[0]:
			n++
		case ' ', '\t':
		default:
			return false
		}
	}
	return n >= 3
}

// isFence: the line opens a fenced code block (indented at most 3 columns).
func (m mdLine) isFence() bool { return m.indent >= 0 && m.indent <= 3 && m.fence.opens() }

// listState is what closeFence knows of the lists above the line it reads.
type listState struct {
	item    int  // where the text of a list item that may still be open starts (2 or 3); 0 when none can be
	exact   bool // item is exact (see listMark)
	certain bool // that item is open for sure: it surely started here and every line since is blank or indented as far as its text
	blank   bool // the line before is blank (or there is none)
	closed  bool // the line before closed a fence
	whole   bool // the line before is a block by itself (a heading, a thematic break)
	para    bool // the line before is paragraph text that a list marker cannot interrupt unless it is eager
}

// line notes a line that opens no fence. A blank line followed by a line indented less than the
// item's text ends the item; so does a list marker that is not inside it. A marker that cannot
// interrupt the paragraph above it (a number other than 1, an empty item) starts no item.
func (s *listState) line(m mdLine) {
	if m.indent < 0 {
		*s = listState{item: s.item, exact: s.exact, certain: s.certain, blank: true}
		return
	}
	if m.indent < s.item { // a line indented less than the item's text: over after a blank line, maybe over (a lazy line keeps it) otherwise
		s.certain = false
		if s.blank {
			s.item = 0
		}
	}
	startsPara := s.blank || s.closed || s.whole || s.para
	switch {
	case m.mark.col == 0:
		s.para = m.plain && startsPara
	case s.para && !m.mark.eager && (s.item == 0 || m.indent >= s.item):
		s.para = !m.mark.empty
	default:
		if s.item == 0 || m.indent < s.item {
			s.item, s.exact, s.certain = 0, false, false
			if m.mark.col <= 3 {
				s.item, s.exact = m.mark.col, m.mark.exact
				s.certain = (m.mark.eager || s.blank || s.closed || s.whole) && !m.mark.empty
			}
		}
		s.para = false
	}
	s.blank, s.closed, s.whole = false, false, m.whole
}

// closeFence keeps the worker's markdown from swallowing the sections after it. A fenced code
// block left open runs to the end of the body: Why, the worker's lists and the footer would render
// as code. It reads fences as GitHub does (CommonMark: a closing fence has the opening one's
// character, at least its length and nothing after it but spaces and tabs) and leaves none open:
//   - \r\n and a lone \r are line endings too; they become \n first.
//   - A fence no line closes gets a closing fence appended, as indented as its opener.
//   - A fence in a list item, or in a quote, ends with its container, so it needs nothing. That
//     includes a fence that starts a list item ("1. ```sh"), which is read to its closing fence so
//     that this line is not taken for the opener of a new one.
//   - A fence indented 2 or 3 columns that a list item may still hold is the hard case: a line
//     indented less than the item's text ends the item and the fence with it, and a closing fence
//     appended then would open a new one; and a line indented 4 or more that looks like a closing
//     fence closes it in the item but is code at the top level. Line by line the two readings
//     cannot be told apart, so such a fence stays only when no non-blank line before its closing
//     fence (or the end) is indented less than the item's text, and none indented 4 or more looks
//     like its closing fence. Otherwise it is escaped (see escapeFence).
//   - A run longer than maxBodyFence is escaped as well: its closing fence would be as long.
//
// listState says which list item may still be open, and when it is open for sure: a fence such an
// item holds needs nothing. Otherwise it errs towards "may be": a fence that needed no escape gets
// one, never the other way round. A fence indented 4 or more is code, or sits in an item the next
// section ends. HTML blocks (<pre>, <script> and the like) are not read: they can still swallow
// what follows, which the plan accepts (Verification sits above What).
func closeFence(s string) string {
	lines := strings.Split(lineEndings.Replace(s), "\n")
	ml := make([]mdLine, len(lines))
	for i, l := range lines {
		ml[i] = scanLine(l)
	}
	st := listState{blank: true}
	for i := 0; i < len(lines); i++ {
		o := ml[i]
		switch {
		case o.isFence():
			held := st.item > 0 && st.item <= o.indent // a list item may hold the fence
			if held && st.certain && st.exact {
				// it does: the fence ends with its closing fence or with the item, so it needs nothing
				end, closed := itemFenceEnd(ml, i, st.item, o.fence)
				i = end
				if closed {
					st.blank, st.closed, st.whole, st.para = false, true, false, false
				} else {
					st.item, st.certain, st.blank, st.whole, st.para = 0, false, ml[end].indent < 0, false, false
				}
				continue
			}
			col := 0 // when an item may hold the fence: where its text starts, or the fence's own column when that is unknown
			if held {
				col = o.indent
				if st.exact {
					col = st.item
				}
			}
			end, ok := fenceEnd(ml, i, col)
			switch {
			case !ok || o.fence.run > maxBodyFence:
				lines[i] = escapeFence(lines[i], o.indent)
				st.line(mdLine{indent: o.indent})
			case end == len(lines):
				return strings.Join(lines, "\n") + "\n" + strings.Repeat(" ", o.indent) + strings.Repeat(string(o.fence.char), o.fence.run)
			default:
				i = end
				if col == 0 {
					st.item, st.certain = 0, false
				}
				st.blank, st.closed, st.whole, st.para = false, true, false, false
			}
		case o.mark.first.opens() && (o.mark.eager || st.blank || st.closed):
			outer := st.item
			st.line(o)
			end, closed := itemFenceEnd(ml, i, o.mark.col, o.mark.first)
			i = end
			switch {
			case closed:
				st.blank, st.closed = false, true
			case outer == 0 || o.indent < outer:
				st.item, st.certain, st.blank = 0, false, ml[end].indent < 0 // the item that started here is over
			default:
				st.blank = ml[end].indent < 0 // an item inside the open one is over
			}
		default:
			st.line(o)
		}
	}
	return strings.Join(lines, "\n")
}

// fenceEnd is where the fence opened at ml[i] ends: the index of its closing line, len(ml) when no
// line closes it, ok == false when it cannot be told (see closeFence). A col above 0 says that a
// list item whose text starts there may hold the fence.
func fenceEnd(ml []mdLine, i, col int) (end int, ok bool) {
	o := ml[i]
	for j := i + 1; j < len(ml); j++ {
		l := ml[j]
		if col > 0 {
			if l.indent < 0 {
				continue
			}
			if l.indent < col {
				return 0, false
			}
		}
		if l.fence.closes(o.fence) {
			if l.indent <= 3 {
				return j, true
			}
			if col > 0 {
				return 0, false
			}
		}
	}
	return len(ml), true
}

// itemFenceEnd is where the fence f that is in a list item whose text starts at col ends, the fence
// being opened at ml[i] (or starting the item there): its closing line (indented from col up to 3
// columns more), or the line before the first one indented less than col, which ends the item.
func itemFenceEnd(ml []mdLine, i, col int, f fenceRun) (end int, closed bool) {
	for j := i + 1; j < len(ml); j++ {
		l := ml[j]
		switch {
		case l.indent < 0:
		case l.indent < col:
			return j - 1, false
		case l.fence.closes(f) && l.indent <= col+3:
			return j, true
		}
	}
	return len(ml) - 1, false
}

// escapeFence stops a line from being a fence: a backslash before its first character, in place of
// one of its leading spaces when it has one, so the text keeps its length.
func escapeFence(l string, indent int) string {
	if indent == 0 {
		return `\` + l
	}
	return l[:indent-1] + `\` + l[indent:]
}
