# The SpeexDSP echo canceller subset vendored in firmware/third_party/speexdsp (BSD 3-clause, see COPYING there).
set(speex ../../../third_party/speexdsp)
idf_component_register(
  SRCS ${speex}/libspeexdsp/mdf.c ${speex}/libspeexdsp/fftwrap.c ${speex}/libspeexdsp/kiss_fft.c
       ${speex}/libspeexdsp/kiss_fftr.c ${speex}/libspeexdsp/preprocess.c ${speex}/libspeexdsp/filterbank.c
  INCLUDE_DIRS ${speex}/include
  PRIV_INCLUDE_DIRS ${speex}/libspeexdsp
)
# Third-party code: built for speed and without this project's warning set.
target_compile_options(${COMPONENT_LIB} PRIVATE -DHAVE_CONFIG_H -O2 -w)
