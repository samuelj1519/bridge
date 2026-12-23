//go:build darwin

package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"strconv"
	"syscall"

	"bridge/internal/single"
	"bridge/internal/worker"
	"golang.org/x/sys/unix"
)

const usage = `bridge member ROOT [LIMIT [NODE AGENT_SCRIPT GGUF]]
bridge init ROOT SESSION HC_SOCKET ADDRESS [LIMIT fixed|agent] [--prompt]
bridge serve ROOT
bridge status ROOT
bridge pause ROOT EPOCH ID
bridge lookup ROOT ID
bridge clock`

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(args []string) error {
	syscall.Umask(0077)
	if len(args) == 1 && args[0] == "clock" {
		var now unix.Timespec
		if err := unix.ClockGettime(unix.CLOCK_UPTIME_RAW, &now); err != nil {
			return err
		}
		fmt.Println(now.Nano())
		return nil
	}
	if len(args) < 2 {
		return errors.New(usage)
	}
	op, root := args[0], args[1]
	prompt := op == "init" && args[len(args)-1] == "--prompt"
	if prompt {
		args = args[:len(args)-1]
	}
	var id string
	var epoch int
	switch {
	case op == "member" && len(args) == 2:
		return worker.Run(root)
	case op == "member" && (len(args) == 3 || len(args) == 6):
		limit, err := strconv.Atoi(args[2])
		if err != nil {
			return errors.New(usage)
		}
		var agent []string
		if len(args) == 6 {
			agent = args[3:]
		}
		return worker.RunSeries(root, limit, agent)
	case op == "init" && len(args) == 5:
		return single.Init(root, args[2], args[3], args[4], 1, false, prompt)
	case op == "init" && len(args) == 7:
		limit, err := strconv.Atoi(args[5])
		if err != nil || limit < 1 || limit > 100 || args[6] != "fixed" && args[6] != "agent" {
			return errors.New(usage)
		}
		return single.Init(root, args[2], args[3], args[4], limit, args[6] == "agent", prompt)
	case op == "serve" && len(args) == 2:
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer stop()
		return single.Serve(ctx, root)
	case op == "status" && len(args) == 2:
		op = "view"
	case op == "lookup" && len(args) == 3:
		id = args[2]
	case op == "pause" && len(args) == 4:
		n, err := strconv.Atoi(args[2])
		if err != nil || n <= 0 {
			return errors.New(usage)
		}
		epoch, id = n, args[3]
	default:
		return errors.New(usage)
	}
	b, err := single.Control(root, op, id, epoch)
	if err != nil {
		return err
	}
	_, err = os.Stdout.Write(b)
	return err
}
