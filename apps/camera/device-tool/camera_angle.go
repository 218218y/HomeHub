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
// It does report exactly where it looks, in a tenth of a second and over the connection that carries its picture.
// A saved angle is therefore reached by steps, and the camera's own report decides how many are left.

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
	// is how a distance between whole steps is made.
	tickTime = 86 * time.Millisecond
	// One model reports the previous angle until this long after it stopped.
	settleTime = 200 * time.Millisecond
	stepTime   = 5*tickTime + settleTime
	// And another one now and then this long after that.
	latestReport = 1500 * time.Millisecond
	// Until this long after the last step, a movement is carried out as one step however long it is.
	restTime = 1200 * time.Millisecond
	// Two steps that come closer than this are one.
	shortestGap = 100 * time.Millisecond
	mostRounds  = 4
	// Both axes are reported as a part of this range.
	motorRange = 100
)

// axis is one of the two motors. They cannot turn together: a step of one ends the step of the other.
type axis struct {
	more, less string  // The direction that raises the reported value, and the one that lowers it.
	tick       float64 // How far one tick turns.
	step       int     // The ticks of one step.
	carry      float64 // The ticks that a longer movement adds of itself.
	of         func(cameraAngle) float64
}

// motor drives one camera through its open connection.
type motor struct {
	link motorLink
	axes [2]axis
	last time.Time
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
		tilt, carry = 1.55, 1.8
	case "mxiang.camera.c500os":
		pan, tilt, step = 0.46, 2.78, 4
	}
	return &motor{link: link, axes: [2]axis{
		{"left", "right", pan, step, carry, func(a cameraAngle) float64 { return a.Angle }},
		{"up", "down", tilt, step, carry, func(a cameraAngle) float64 { return a.Elevation }},
	}}
}

// tolerance is what may be left after a round. The camera reports whole units on some models, and the moment a step
// reaches it is not exact, so that later rounds are content with less.
func (a axis) tolerance(round int) float64 {
	return max(1, 1.2*a.tick) * (1 + 0.4*float64(round))
}

func pause(ctx context.Context, wait time.Duration) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(wait):
		return nil
	}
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
		for _, reply := range link.Replies() {
			body, found := strings.CutPrefix(reply, angleReply)
			var report struct {
				Ret              *int
				Angle, Elevation *float64
			}
			if !found || json.Unmarshal([]byte(strings.TrimRight(body, "\x00")), &report) != nil ||
				report.Ret == nil || *report.Ret != 0 || report.Angle == nil || report.Elevation == nil {
				continue
			}
			if angle := (cameraAngle{*report.Angle, *report.Elevation}); angle.valid() {
				return angle, nil
			}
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

// drive moves by a number of ticks, at least those of one step, in one movement.
func (m *motor) drive(ctx context.Context, a axis, ticks int) error {
	direction := a.more
	if ticks < 0 {
		direction, ticks = a.less, -ticks
	}
	steps := (ticks + a.step - 1) / a.step
	if steps > 1 {
		if err := pause(ctx, restTime-time.Since(m.last)); err != nil {
			return err
		}
	}
	for i := range steps {
		if i > 0 {
			gap := time.Duration((float64(ticks-a.step) - a.carry) / float64(steps-1) * float64(tickTime))
			if err := pause(ctx, max(gap, shortestGap)); err != nil {
				return err
			}
		}
		if err := m.link.StepContext(ctx, direction); err != nil {
			return err
		}
		m.last = time.Now()
	}
	return pause(ctx, stepTime)
}

// turn drives and answers with the angle after it. A step is lost now and then, so that a movement which did nothing
// is tried again. The second one that does nothing met the end of the range.
func (m *motor) turn(ctx context.Context, a axis, from cameraAngle, ticks int) (cameraAngle, error) {
	for range 2 {
		if err := m.drive(ctx, a, ticks); err != nil {
			return cameraAngle{}, err
		}
		if now, err := restingAngle(ctx, m.link, from); err != nil || now != from {
			return now, err
		}
	}
	return from, errRangeEnd
}

// approach makes one attempt at a distance. What is less than a step is made of a longer way and a step back. The
// single step comes last, because it needs no rest before it.
func (m *motor) approach(ctx context.Context, a axis, from cameraAngle, to float64) (cameraAngle, error) {
	ticks := int(math.Round((to - a.of(from)) / a.tick))
	if ticks <= -a.step || ticks >= a.step {
		return m.turn(ctx, a, from, ticks)
	}
	back := -a.step
	if ticks < 0 {
		back = a.step
	}
	first, second := ticks-back, back
	if end := a.of(from) + float64(first)*a.tick; end < 0 || end > motorRange {
		first, second = second, first
	}
	middle, err := m.turn(ctx, a, from, first)
	if err != nil {
		return middle, err
	}
	return m.turn(ctx, a, middle, second)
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
	now, err := readAngle(moving, m.link)
	if err != nil {
		return cameraAngle{}, err
	}
	for _, axis := range m.axes {
		for round := range mostRounds {
			to := axis.of(target)
			if math.Abs(to-axis.of(now)) <= axis.tolerance(round) {
				break
			}
			now, err = m.approach(moving, axis, now, to)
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
