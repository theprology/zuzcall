import numpy as np
import parselmouth as pm
from parselmouth.praat import call

def inflect(x, rate, contours):
    sound = pm.Sound(x.astype(float), rate)
    pitch = sound.to_pitch(time_step=.01, pitch_floor=65, pitch_ceiling=450)
    freq = pitch.selected_array['frequency']
    voiced = freq > 0
    times, freq = pitch.xs()[voiced], freq[voiced]
    if len(freq) < 5:
        return x
    position = (times-times[0])/(times[-1]-times[0])
    shift = np.interp(position, *zip(*contours))
    manip = call(sound, 'To Manipulation', .01, 65, 450)
    tier = call(manip,'Extract pitch tier')
    call(tier,'Remove points between',0,sound.duration)
    for t,hz,delta in zip(times,freq,shift):
        call(tier,'Add point',t,hz*2**(delta/12))
    call([tier,manip],'Replace pitch tier')
    return call(manip,'Get resynthesis (overlap-add)').values[0]

