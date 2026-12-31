package main

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"strings"
	"time"
)

// A motor camera moves in steps only: the command that names a position is ignored on every model that was tried.
// It does report where it looks, over the connection that carries its picture and also while it turns. A saved angle is
// therefore reached in one movement of each motor: steps keep it going, and its own reports tell when the last one is
// due. It does not come back for what is less than half a step, because that is seen as a jump.

// cameraAngle is where the camera looks, as a part of its range. Angle grows to the left and elevation grows upwards.
type cameraAngle struct {
	Angle     float64 `json:"angle"`
	Elevation float64 `json:"elevation"`
}

func (a cameraAngle) valid() bool {
	in := func(v float64) bool { return v >= 0 && v <= motorRange }
	return in(a.Angle) && in(a.Elevation)
}

// reachable tells whether a request may name this angle. None asks only where the camera looks.
func (a *cameraAngle) reachable() bool { return a == nil || a.valid() }

// motorLink is what a movement needs of the open connection.
type motorLink interface {
	StepContext(ctx context.Context, direction string) error
	Motor(body string) error
	Replies() []string
}

var (
	errAngleUnknown = errors.New("the camera did not report its angle")
	errRangeEnd     = errors.New("the motor does not turn any further")
)

const (
	angleQuery  = `{"operation":6}`
	angleReply  = "cmd=0x113 "
	anglePoll   = 20 * time.Millisecond
	angleWait   = 700 * time.Millisecond
	moveTimeout = 12 * time.Second

	// The motor answers a step with a few short ticks. A step that comes before they ended starts them again, which
	// is how it keeps going, and how a distance between whole steps is made.
	tickTime = 86 * time.Millisecond
	// One model reports the previous angle until this long after it stopped.
	settleTime = 200 * time.Millisecond
	stepTime   = 5*tickTime + settleTime
	// And another one now and then this long after that.
	latestReport = 1500 * time.Millisecond
	// Until this long after the last step, a movement in another direction begins with one step that cannot be
	// prolonged. A long way makes up for it.
	restTime = 1200 * time.Millisecond
	shortWay = 15
	// How often a movement is prolonged. Two steps that come closer than the gap are one.
	keepTime    = 250 * time.Millisecond
	shortestGap = 100 * time.Millisecond
	// How often the angle is asked for on the way, and how old it is when the answer arrives.
	reportEvery = 60 * time.Millisecond
	reportAge   = 40 * time.Millisecond
	mostRounds  = 3
	// Both axes are reported as a part of this range.
	motorRange = 100
)

// axis is one of the two motors. They cannot turn together: a step of one ends the step of the other.
type axis struct {
	more, less string  // The direction that raises the reported value, and the one that lowers it.
	tick       float64 // How far one tick turns.
	step       int     // The ticks of one step.
	carry      float64 // The ticks that a longer movement is ahead of its steps, and runs on after the last one.
	of         func(cameraAngle) float64
	live       func(cameraAngle) float64 // The same in a report that is made while the motor turns.
}

// motor drives one camera through its open connection.
type motor struct {
	link motorLink
	axes [2]axis
	// The last step, and where the camera looked before the movement that it was part of.
	last time.Time
	from cameraAngle
}

// The ticks of each model, as measured.
func newMotor(link motorLink, model string) *motor {
	pan, tilt, step, carry := 0.8, 1.8, 5, 0.0
	switch model {
	case "chuangmi.camera.061a03":
		tilt = 1.4
	case "chuangmi.camera.046c04":
		pan, tilt = 0.7, 2.6
	case "mxiang.camera.moc006":
		pan = 0.7
	case "mxiang.camera.c301":
		tilt, carry = 1.55, 1.2
	case "mxiang.camera.c500os":
		pan, tilt, step = 0.46, 2.78, 4
	}
	angle := func(a cameraAngle) float64 { return a.Angle }
	elevation := func(a cameraAngle) float64 { return a.Elevation }
	turning := elevation
	if model == "mxiang.camera.c301" {
		// On the way it reports a part of what it can reach, and at rest a part of a larger range.
		turning = func(a cameraAngle) float64 { return 49.87 + 0.4472*a.Elevation }
	}
	return &motor{link: link, axes: [2]axis{
		{"left", "right", pan, step, carry, angle, angle},
		{"up", "down", tilt, step, carry, elevation, turning},
	}}
}

// ticks is the way to a target, with the direction as its sign.
func (a axis) ticks(from cameraAngle, to float64) float64 { return (to - a.of(from)) / a.tick }

// content tells whether the rest of a way is left as it is. One step more would not end closer, or hardly.
func (a axis) content(left float64, round int) bool {
	most := float64(a.step) / 2
	if round > 0 {
		most += 0.5
	}
	return math.Abs(left) <= most
}

func (a axis) towards(ticks float64) string {
	if ticks < 0 {
		return a.less
	}
	return a.more
}

func ticksIn(d time.Duration) float64 { return d.Seconds() / tickTime.Seconds() }

func (m *motor) send(ctx context.Context, direction string) error {
	err := m.link.StepContext(ctx, direction)
	m.last = time.Now()
	return err
}

func pause(ctx context.Context, wait time.Duration) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(wait):
		return nil
	}
}

// reports reads the angles among the replies that arrived.
func reports(link motorLink) []cameraAngle {
	var found []cameraAngle
	for _, reply := range link.Replies() {
		body, ok := strings.CutPrefix(reply, angleReply)
		var report struct {
			Ret              *int
			Angle, Elevation *float64
		}
		if !ok || json.Unmarshal([]byte(strings.TrimRight(body, "\x00")), &report) != nil ||
			report.Ret == nil || *report.Ret != 0 || report.Angle == nil || report.Elevation == nil {
			continue
		}
		if angle := (cameraAngle{*report.Angle, *report.Elevation}); angle.valid() {
			found = append(found, angle)
		}
	}
	return found
}

func readAngle(ctx context.Context, link motorLink) (cameraAngle, error) {
	link.Replies()
	if err := link.Motor(angleQuery); err != nil {
		return cameraAngle{}, err
	}
	for until := time.Now().Add(angleWait); time.Now().Before(until); {
		if err := pause(ctx, anglePoll); err != nil {
			return cameraAngle{}, err
		}
		if found := reports(link); len(found) > 0 {
			return found[0], nil
		}
	}
	return cameraAngle{}, errAngleUnknown
}

// restingAngle waits for two reports that agree. A camera that still shows where it stood before gets more time.
func restingAngle(ctx context.Context, link motorLink, before cameraAngle) (cameraAngle, error) {
	var last cameraAngle
	started := time.Now()
	for first := true; ; first = false {
		now, err := readAngle(ctx, link)
		if err != nil {
			return cameraAngle{}, err
		}
		if !first && now == last && (now != before || time.Since(started) >= latestReport) {
			return now, nil
		}
		last = now
		if err := pause(ctx, 40*time.Millisecond); err != nil {
			return cameraAngle{}, err
		}
	}
}

// drive goes a number of ticks in one movement, at least those of one step.
func (m *motor) drive(ctx context.Context, a axis, from cameraAngle, ticks float64) error {
	direction, way, step := a.towards(ticks), math.Abs(ticks), float64(a.step)
	if way > step && way < shortWay {
		if err := pause(ctx, restTime-time.Since(m.last)); err != nil {
			return err
		}
	}
	m.from = from
	if err := m.send(ctx, direction); err != nil {
		return err
	}
	m.link.Replies()
	// How far the motor was when it was seen last. Between the reports it goes on by the clock, until its step ends.
	seen, at, asked := a.carry, m.last, time.Time{}
	for {
		now := time.Now()
		gone := seen + min(ticksIn(now.Sub(at)), step-ticksIn(at.Sub(m.last)))
		// The last step is due when only its own ticks are left.
		due := way - step - a.carry - gone
		if due <= 0.5 {
			if due > 0.5-step && now.Sub(m.last) >= shortestGap {
				if err := m.send(ctx, direction); err != nil {
					return err
				}
			}
			return pause(ctx, stepTime)
		}
		if due > 2 && now.Sub(m.last) >= keepTime {
			if err := m.send(ctx, direction); err != nil {
				return err
			}
		}
		if now.Sub(asked) >= reportEvery {
			asked = now
			if err := m.link.Motor(angleQuery); err != nil {
				return err
			}
		}
		if err := pause(ctx, anglePoll); err != nil {
			return err
		}
		for _, report := range reports(m.link) {
			// Where the movement began is reported all along, between the others.
			if report == from {
				continue
			}
			passed := (a.live(report) - a.of(from)) / a.tick * math.Copysign(1, ticks)
			if passed > 0 && passed <= gone+3 {
				seen, at = passed, time.Now().Add(-reportAge)
			}
		}
	}
}

// turn drives and answers with the angle after it. A step is lost now and then, so that a movement which did nothing
// is tried again. The second one that does nothing met the end of the range.
func (m *motor) turn(ctx context.Context, a axis, from cameraAngle, ticks float64) (cameraAngle, error) {
	for range 2 {
		if err := m.drive(ctx, a, from, ticks); err != nil {
			return cameraAngle{}, err
		}
		if now, err := restingAngle(ctx, m.link, from); err != nil || now != from {
			return now, err
		}
	}
	return from, errRangeEnd
}

// nudge begins a movement with the way that is shorter than one step. The other motor ends that step as soon as it
// starts, so that it can be of any length when a long way of the other one follows.
func (m *motor) nudge(ctx context.Context, from, target cameraAngle) error {
	for i, axis := range m.axes {
		other := m.axes[1-i]
		way := axis.ticks(from, axis.of(target))
		if math.Abs(way) < 1 || math.Abs(way) >= float64(axis.step) || math.Abs(other.ticks(from, other.of(target))) < shortWay {
			continue
		}
		if err := m.send(ctx, axis.towards(way)); err != nil {
			return err
		}
		return pause(ctx, time.Duration(math.Abs(way)*float64(tickTime)))
	}
	return nil
}

// moveTo turns the camera to an angle and answers with the one it stands at. The end of its range is no error, and
// neither is a camera that needs too long: the answer shows it.
func (m *motor) moveTo(ctx context.Context, target cameraAngle) (cameraAngle, error) {
	moving, cancel := context.WithTimeout(ctx, moveTimeout)
	defer cancel()
	// The last request may have left a step on its way.
	if err := pause(moving, stepTime-time.Since(m.last)); err != nil {
		return cameraAngle{}, err
	}
	var now cameraAngle
	var err error
	if time.Since(m.last) < latestReport {
		now, err = restingAngle(moving, m.link, m.from)
	} else {
		now, err = readAngle(moving, m.link)
	}
	if err != nil {
		return cameraAngle{}, err
	}
	m.from = now
	if err := m.nudge(moving, now, target); err != nil {
		return cameraAngle{}, err
	}
	// The motor that has a long way goes first: it ends the step of the nudge.
	order := m.axes
	if math.Abs(order[0].ticks(now, order[0].of(target))) < float64(order[0].step) {
		order[0], order[1] = order[1], order[0]
	}
	for _, axis := range order {
		for round := range mostRounds {
			left := axis.ticks(now, axis.of(target))
			if axis.content(left, round) {
				break
			}
			now, err = m.turn(moving, axis, now, left)
			if errors.Is(err, errRangeEnd) {
				break
			}
			if errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil {
				return readAngle(ctx, m.link)
			}
			if err != nil {
				return cameraAngle{}, err
			}
		}
	}
	return now, nil
}

// angleMoves lets one movement at a time use the connection. The next request takes its place at once.
type angleMoves struct {
	motor  *motor
	cancel context.CancelFunc
	free   chan struct{}
}

// stop ends the movement under way. A step that was already sent is still carried out.
func (m *angleMoves) stop() {
	if m.cancel != nil {
		m.cancel()
		<-m.free
		m.cancel = nil
	}
}

// start turns to a target, or without one only asks where the camera looks. The answer comes from another goroutine,
// after the connection is free.
func (m *angleMoves) start(ctx context.Context, link motorLink, model string, target *cameraAngle, answer func(cameraAngle, error)) {
	m.stop()
	if m.motor == nil {
		m.motor = newMotor(link, model)
	}
	moving, cancel := context.WithCancel(ctx)
	free := make(chan struct{})
	m.cancel, m.free = cancel, free
	go func() {
		var now cameraAngle
		var err error
		if target == nil {
			now, err = readAngle(moving, link)
		} else {
			now, err = m.motor.moveTo(moving, *target)
		}
		cancel()
		close(free)
		answer(now, err)
	}()
}
