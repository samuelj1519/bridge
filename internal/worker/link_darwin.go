package worker

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"path/filepath"
	"sync/atomic"
	"time"
)

type memberLink struct {
	*net.UnixConn
	reader *bufio.Reader
	sent   atomic.Bool
}

func openMember(ctx context.Context, root string, pid int) (*memberLink, string, error) {
	if !privateDir(root) {
		return nil, "", errIdentity
	}
	c, peer, err := dial(ctx, filepath.Join(root, "member.sock"))
	if err != nil {
		return nil, "", err
	}
	link := &memberLink{UnixConn: c, reader: bufio.NewReaderSize(c, 8192)}
	var boot string
	if peer != pid || readMessage(link.reader, &boot) != nil || boot == "" || ctx.Err() != nil {
		c.Close()
		return nil, "", errIdentity
	}
	return link, boot, nil
}

func (c *memberLink) Send(cmd Command) error {
	if !c.sent.CompareAndSwap(false, true) {
		return errors.New("one command per member connection")
	}
	if (cmd.Op == "query" || cmd.Op == "wait") && cmd != (Command{Op: cmd.Op}) {
		return errors.New("receipt query must contain no expected evidence")
	}
	if err := c.SetWriteDeadline(time.Now().Add(100 * time.Millisecond)); err != nil {
		return err
	}
	return json.NewEncoder(c.UnixConn).Encode(cmd)
}

func (c *memberLink) Read() (Report, error) {
	if err := c.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
		return Report{}, err
	}
	var r Report
	if err := readMessage(c.reader, &r); err != nil {
		return Report{}, err
	}
	return r, nil
}

func readMessage(r *bufio.Reader, dst any) error {
	data, err := r.ReadSlice('\n')
	if err != nil {
		return err
	}
	return decode(data, dst)
}

func decode(data []byte, dst any) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return err
	}
	if dec.Decode(new(json.RawMessage)) != io.EOF {
		return errors.New("unexpected data after JSON value")
	}
	return nil
}
