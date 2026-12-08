# One second of sound, as sine waves

A web page for getting a feel for Fourier synthesis. It records one second
from your microphone, finds the sine waves that add up to exactly that
second, and lets you switch them off and on while you listen.

![The page with the plucked chord demo playing](docs/screenshot.png)

## Run it

You need Node.js, [uv](https://docs.astral.sh/uv/) and a current browser.

```sh
npm run serve
```

Then open <http://127.0.0.1:8431>.

The page must be served from localhost. Browsers do not give microphone
access to a page opened as a file. Any static file server works if you do
not have uv; nothing is built or bundled.

No microphone? Use the "Square wave" or "Plucked chord" demo buttons.

## What you can do

1. **Capture.** Click record, wait for the 3-2-1 countdown, and make your
   sound while the red bar fills. The bar lasts exactly the recorded second.
2. **Listen and compare.** Play the recording, the sound rebuilt from the
   sine waves that are switched on, or only what you removed.
3. **Remove sine waves.** Drag across the chart to switch sine waves off
   (hold Shift to switch them back on), or keep only the loudest N.
   "Build it up" plays 1, 2, 4, 8 … sine waves in turn until all are on.
4. **Solo.** Hear each of the 12 loudest sine waves alone.

Try a whistle, a sung vowel, a clap and the word "six". They need very
different numbers of sine waves before they sound right.

## What is true here, and what is unusual

This page does something audio software normally does not, and it is worth
knowing why before you draw conclusions from it.

**It uses one window, a whole second long.** Most tools cut sound into
short windows of about 2,048 samples (43 ms) and analyse each one. This
page transforms the entire second at once. At a 48 kHz sample rate that is
48,000 samples in and 24,001 sine waves out: one at every whole number of
Hz from 0 to 24,000.

**That is exact.** A Fourier transform of N samples is a lossless rewrite
of N numbers as N other numbers, for any N. With every sine wave on, the
rebuilt sound matches the recording sample for sample. You can check the
principle in one line of NumPy: `np.fft.irfft(np.fft.rfft(x), len(x))`
returns `x` for any length.

**But it is not how you would analyse a sound.** Each sine wave here plays
at one fixed loudness for the whole second. So:

- The orange bars do not move. Each is a figure for the entire second. A
  tone that sounds for half the second shows at half its loudness.
- Nothing on that chart says *when* anything happens. That is held in each
  sine wave's phase (where in its cycle it starts), which is not drawn.
  A clap and a second of steady hiss can have the same bars.
- A sound that changes over the second is made of sine waves that do not
  change. Neighbouring sine waves, 1 Hz apart, drift in and out of step
  with each other: where they are in step the sound is loud, and where
  they are out of step they cancel. A note that fades is a steady sine
  wave plus close neighbours beating against it.
- "Loudest first" therefore means largest contribution over the whole
  second. A short loud sound ranks below a long quiet one.

**The page also shows the usual view.** While a sound plays, a white line
on the chart shows the spectrum of the 43 ms slice you are hearing, like a
graphic equaliser. The panel below it shows every slice at once: time left
to right, pitch upward, brighter is louder. Comparing the still bars with
the moving line is the point of the page.

Short windows can say when something happened but only place its pitch to
within about 23 Hz. The one-second window places pitch to 1 Hz and says
nothing directly about when. You cannot have both.

## How it is built

Plain HTML, CSS and JavaScript modules. No framework, no build step.

| File | What it does |
|---|---|
| `dsp.js` | Fourier transform for any length (Bluestein's algorithm), whole-second analysis and rebuild, short-slice spectrum, demo signals |
| `recorder-worklet.js` | Captures one second in an AudioWorklet, with no memory allocation per audio block |
| `app.js` | Recording flow, drawing, erase and restore, playback |
| `test/` | Unit tests for the DSP, and an end-to-end test |

## Tests

```sh
npm test            # DSP unit tests
npm install         # once, for the browser test
npm run test:e2e    # drives the page in Google Chrome with a fake microphone
```

The unit tests check the transform against a direct calculation, and that
a full rebuild matches its input to within 1e-9 at 48,000 and 44,100
samples. The end-to-end test needs Google Chrome installed.

## Not yet checked

- A real microphone. The automated test uses Chrome's fake one.
- Whether the white line and play marker are in time with what you hear.
- Safari and Firefox.
