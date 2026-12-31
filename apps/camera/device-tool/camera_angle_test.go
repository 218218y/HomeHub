package main

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

// motorFixture turns as the real motors do: a step is a few ticks, and a new step takes the place of the last one. A
// movement that begins too soon after the last step is one step long.
type motorFixture struct {
	axes      [2]axis
	at        cameraAngle
	direction string
	started   time.Time
	stiff     bool
	steps     int
	lose      map[int]bool
	rested    cameraAngle // Reported until it rests again, before the angle on the way.
	starts    []string    // The direction of each movement from standstill.
	replies   []string
}

func newMotorFixture(model string) *motorFixture {
	at := cameraAngle{60, 70}
	return &motorFixture{axes: newMotor(nil, model).axes, at: at, rested: at}
}

func (m *motorFixture) turned(ticks int) cameraAngle {
	at := m.at
	for i, axis := range m.axes {
		value := []*float64{&at.Angle, &at.Elevation}[i]
		switch m.direction {
		case axis.more:
			*value += float64(ticks) * axis.tick
		case axis.less:
			*value -= float64(ticks) * axis.tick
		}
		*value = max(0, min(motorRange, *value))
	}
	return at
}

func (m *motorFixture) ticks() int {
	return min(m.axes[0].step, int((time.Since(m.started)+tickTime/2)/tickTime))
}

func (m *motorFixture) StepContext(_ context.Context, direction string) error {
	if m.steps++; m.lose[m.steps] {
		return nil
	}
	if moving := m.ticks() < m.axes[0].step && direction == m.direction; !moving {
		m.stiff = direction != m.direction && time.Since(m.started) < restTime
		m.starts = append(m.starts, direction)
	} else if m.stiff {
		return nil
	}
	m.at = m.turned(m.ticks())
	m.direction, m.started = direction, time.Now()
	return nil
}

func (m *motorFixture) Motor(string) error {
	report := func(angle, elevation float64) {
		m.replies = append(m.replies, "cmd=0x114 x", fmt.Sprintf(`cmd=0x113 {"ret":0,"angle":%.2f,"elevation":%.2f}`, angle, elevation)+"\x00")
	}
	at := m.turned(m.ticks())
	if m.ticks() >= m.axes[0].step {
		m.rested = at
	}
	report(m.rested.Angle, m.rested.Elevation)
	if at != m.rested {
		// The scale of the way, found from the two ends of what `live` makes of it.
		low, high := m.axes[1].live(cameraAngle{}), m.axes[1].live(cameraAngle{0, 1})
		report(at.Angle, (at.Elevation-low)/(high-low))
	}
	return nil
}

func (m *motorFixture) Replies() []string {
	found := m.replies
	m.replies = nil
	return found
}

func TestMoveReachesAnAngleOnEveryModel(t *testing.T) {
	for _, model := range []string{"chuangmi.camera.061a03", "chuangmi.camera.046c04", "mxiang.camera.moc006", "mxiang.camera.c301", "mxiang.camera.c500os"} {
		for _, target := range []cameraAngle{{60, 70}, {61.4, 67}, {40, 72}, {30, 90}, {90, 55}, {63, 93}, {99, 99}} {
			for _, lose := range []map[int]bool{nil, {2: true}} {
				synctest.Test(t, func(t *testing.T) {
					m := newMotorFixture(model)
					m.lose = lose
					started := time.Now()
					got, err := newMotor(m, model).moveTo(t.Context(), target)
					if err != nil {
						t.Fatal(model, target, err)
					}
					for _, axis := range m.axes {
						if left := axis.ticks(got, axis.of(target)); !axis.content(left, 1) {
							t.Errorf("%s to %v stopped at %v, lost %v", model, target, got, lose)
						}
						// Coming back is seen as a jump. Only a step that was lost may need it.
						if lose == nil && slices.Contains(m.starts, axis.more) && slices.Contains(m.starts, axis.less) {
							t.Errorf("%s to %v went %v, lost %v", model, target, m.starts, lose)
						}
					}
					if lose == nil && len(m.starts) > 3 {
						t.Errorf("%s to %v stopped on its way: %v", model, target, m.starts)
					}
					if took := time.Since(started); took > moveTimeout+time.Second {
						t.Errorf("%s to %v took %v", model, target, took)
					}
				})
			}
		}
	}
}

// What is less than a step is reached all the same when the other motor has a long way.
func TestAShortWayBeginsALongMovement(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := newMotorFixture("chuangmi.camera.046c04")
		target := cameraAngle{40, 75}
		got, err := newMotor(m, "chuangmi.camera.046c04").moveTo(t.Context(), target)
		if err != nil || !slices.Equal(slices.Compact(m.starts), []string{"up", "right"}) {
			t.Fatal(got, err, m.starts)
		}
		for _, axis := range m.axes {
			if left := axis.ticks(got, axis.of(target)); left > 1.5 || left < -1.5 {
				t.Errorf("%s is %.1f ticks away", axis.more, left)
			}
		}
	})
}

func TestMoveNeedsNoStepAtItsTargetAndEndsWithItsRequest(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		model := "mxiang.camera.moc006"
		m := newMotorFixture(model)
		if got, err := newMotor(m, model).moveTo(t.Context(), cameraAngle{60.5, 71}); err != nil || got != m.at || m.steps != 0 {
			t.Fatal("a camera that already stands there moved", got, err, m.steps)
		}
		var moves angleMoves
		answers := make(chan error, 2)
		moves.start(t.Context(), m, model, &cameraAngle{95, 70}, func(_ cameraAngle, err error) { answers <- err })
		time.Sleep(time.Second)
		moves.stop()
		steps := m.steps
		if err := <-answers; err != context.Canceled || steps == 0 {
			t.Fatal("the movement did not end", err, steps)
		}
		moves.start(t.Context(), m, model, nil, func(at cameraAngle, err error) {
			if at.Angle < 60 || at.Angle >= 95 {
				err = fmt.Errorf("looks at %v", at)
			}
			answers <- err
		})
		if err := <-answers; err != nil || m.steps != steps {
			t.Fatal("where the camera looks", err)
		}
	})
}

type silentMotor struct{ motorFixture }

func (silentMotor) Motor(string) error { return nil }

func TestACameraThatDoesNotReportItsAngleIsNotMoved(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := &silentMotor{}
		if _, err := newMotor(m, "mxiang.camera.c301").moveTo(t.Context(), cameraAngle{1, 1}); err != errAngleUnknown || m.steps != 0 {
			t.Fatal(err, m.steps)
		}
	})
}

func TestSessionTurnsToAnAngleWhileItsPictureGoesOn(t *testing.T) {
	s := startSession(t, "chuangmi.camera.046c04", false)
	s.request(sessionCommand{ID: 1, Operation: "angle"})
	s.asked("motor " + angleQuery)
	s.replies <- `cmd=0x113 {"ret":0, "angle":38,"elevation":47}`
	if got := s.answer(1); got.kind != packetJSON || got.body != `{"angle":38,"elevation":47}` {
		t.Fatalf("angle = %c %s", got.kind, got.body)
	}
	s.request(sessionCommand{ID: 2, Operation: "angle", Target: &cameraAngle{200, 0}})
	s.refused(2, "unsupported")
	// A press of an arrow takes the motor from the movement.
	s.request(sessionCommand{ID: 3, Operation: "angle", Target: &cameraAngle{60, 47}})
	s.asked("motor " + angleQuery)
	s.key(1000)
	s.request(sessionCommand{ID: 4, Operation: "step", Direction: "up"})
	s.asked("step up")
	answers := map[uint32]string{}
	for len(answers) < 2 {
		select {
		case packet := <-s.packets:
			if packet.id == 3 || packet.id == 4 {
				answers[packet.id] = packet.body
			}
		case <-time.After(3 * time.Second):
			t.Fatal("no answer", answers)
		}
	}
	if answers[3] != "cameraUnavailable" || !strings.Contains(answers[4], "sent") {
		t.Fatal(answers)
	}
}
