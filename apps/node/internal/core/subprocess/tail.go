package subprocess

import (
	"io"
	"os"
	"time"
)

const (
	defaultTailPoll = 300 * time.Millisecond
	// DefaultTailMaxBytes: a log file this big, fully read, is truncated. The
	// writer opened it O_APPEND, so it carries on at the new end.
	DefaultTailMaxBytes int64 = 8 << 20
)

// TailFile copies what is appended to path, from byte offset from, into w until
// stop is closed, then reads what is left once more and returns. Blocks.
//
// It exists for a process that outlives the agent (Config.Detached): its output
// goes to a file instead of a pipe, and whoever supervises it, the agent that
// started it or the one that adopted it after a restart, reads the file back
// into its log. A file that shrank under the reader (truncated by someone else)
// is read again from its start. A poll of 0 / maxBytes of 0 take the defaults;
// maxBytes < 0 never truncates.
func TailFile(path string, from int64, w io.Writer, stop <-chan struct{}, poll time.Duration, maxBytes int64) {
	if poll <= 0 {
		poll = defaultTailPoll
	}
	if maxBytes == 0 {
		maxBytes = DefaultTailMaxBytes
	}
	off := from
	buf := make([]byte, 32<<10)
	drain := func(truncate bool) {
		f, err := os.Open(path)
		if err != nil {
			return
		}
		defer f.Close()
		st, err := f.Stat()
		if err != nil {
			return
		}
		if st.Size() < off {
			off = 0
		}
		for {
			n, err := f.ReadAt(buf, off)
			if n > 0 {
				_, _ = w.Write(buf[:n])
				off += int64(n)
			}
			if err != nil || n == 0 {
				break
			}
		}
		if truncate && maxBytes > 0 && off >= maxBytes {
			if os.Truncate(path, 0) == nil {
				off = 0
			}
		}
	}
	t := time.NewTicker(poll)
	defer t.Stop()
	for {
		select {
		case <-stop:
			drain(false)
			return
		case <-t.C:
			drain(true)
		}
	}
}
