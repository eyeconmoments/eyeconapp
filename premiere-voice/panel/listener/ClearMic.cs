// The microphone with whatever the speakers are playing taken out, plus steady background noise, so a video that
// is playing doesn't talk to us. This is Windows' own "Voice Capture DSP", the part made for hands-free calls:
// https://learn.microsoft.com/en-us/windows/win32/medfound/voicecapturedmo
// It gives 16 kHz, 16 bit, mono sound, read here as an endless stream.
using System;
using System.IO;
using System.Media;
using System.Runtime.InteropServices;
using System.Threading;

namespace EyeconVoice
{
    public sealed class ClearMic : Stream, ISoundSource
    {
        const int BytesPerSecond = 32000;
        readonly byte[] ring = new byte[BytesPerSecond * 10];
        readonly object gate = new object();
        readonly ManualResetEvent firstSound = new ManualResetEvent(false);
        long written, taken;
        volatile bool closed;
        readonly SoundPlayer silence = new SoundPlayer(new MemoryStream(Whisper.Wave(new byte[BytesPerSecond])));

        public static string Problem = "";

        // Null if this PC can't do it (the plain microphone is used then).
        public static ClearMic Open()
        {
            Problem = "no sound from it";
            var mic = new ClearMic();
            // Windows only compares the microphone with the speakers while the speakers are awake, so keep them awake
            // with silence.
            mic.silence.PlayLooping();
            var pump = new Thread(mic.Pump) { IsBackground = true, Priority = ThreadPriority.AboveNormal };
            pump.SetApartmentState(ApartmentState.MTA);
            pump.Start();
            if (mic.firstSound.WaitOne(8000)) { return mic; }
            mic.Dispose();
            return null;
        }

        void Pump()
        {
            while (!closed)
            {
                object dsp = null;
                try
                {
                    dsp = Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("745057C7-F353-4F2D-A7EE-58434477730E")));
                    Prepare(dsp);
                    Copy((IMediaObject)dsp);
                }
                catch (COMException e) { Problem = e.Message; }
                catch (InvalidCastException e) { Problem = e.Message; }
                finally { if (dsp != null) { Marshal.FinalReleaseComObject(dsp); } }
                // A headset was plugged in or pulled out: start again with the new default devices.
                for (int i = 0; i < 10 && !closed; i++) { Thread.Sleep(100); }
            }
        }

        static void Prepare(object dsp)
        {
            var key = new PropertyKey { Set = new Guid("6f52c567-0360-4bd2-9617-ccbf1421c939"), Id = 2 };   // system mode
            var echoCancelling = new Variant { Type = 3, Number = 0 };                                      // one microphone, with echo cancelling
            ((IPropertyStore)dsp).SetValue(ref key, ref echoCancelling);

            IntPtr wave = Marshal.AllocCoTaskMem(18);
            try
            {
                Marshal.Copy(new short[] { 1, 1, 16000, 0, 32000, 0, 2, 16, 0 }, 0, wave, 9);   // WAVEFORMATEX: PCM, mono, 16 kHz, 16 bit
                var type = new MediaType
                {
                    Major = new Guid("73647561-0000-0010-8000-00AA00389B71"),
                    Sub = new Guid("00000001-0000-0010-8000-00AA00389B71"),
                    FixedSize = 1,
                    Format = new Guid("05589F81-C356-11CE-BF01-00AA0055595A"),
                    FormatSize = 18,
                    FormatData = wave
                };
                Check(((IMediaObject)dsp).SetOutputType(0, ref type, 0));
            }
            finally { Marshal.FreeCoTaskMem(wave); }
            Check(((IMediaObject)dsp).AllocateStreamingResources());
        }

        void Copy(IMediaObject dsp)
        {
            using (var buffer = new Buffer(BytesPerSecond / 2))
            {
                IntPtr pointer = Marshal.GetComInterfaceForObject(buffer, typeof(IMediaBuffer));
                try { Copy(dsp, buffer, pointer); }
                finally { Marshal.Release(pointer); }
            }
            dsp.FreeStreamingResources();
        }

        void Copy(IMediaObject dsp, Buffer buffer, IntPtr pointer)
        {
            while (!closed)
            {
                OutputBuffer output;
                do
                {
                    buffer.SetLength(0);
                    output = new OutputBuffer { Data = pointer };
                    int status;
                    Check(dsp.ProcessOutput(0, 1, ref output, out status));
                    Add(buffer);
                }
                while ((output.Status & 0x01000000) != 0 && !closed);   // more is waiting
                Thread.Sleep(10);
            }
        }

        void Add(Buffer sound)
        {
            if (sound.Length == 0) { return; }
            lock (gate)
            {
                for (int i = 0; i < sound.Length; i++) { ring[(written + i) % ring.Length] = Marshal.ReadByte(sound.Data, i); }
                written += sound.Length;
                if (written - taken > ring.Length) { taken = written - ring.Length; }
                Monitor.PulseAll(gate);
            }
            firstSound.Set();
        }

        // For sending a phrase to Google while Windows is still reading it.
        public long Written { get { lock (gate) { return written; } } }
        public bool Closed { get { return closed; } }
        public byte[] Copy(long from, long to)
        {
            lock (gate)
            {
                from = Math.Max(from, written - ring.Length);
                var part = new byte[Math.Max(0, to - from)];
                for (int i = 0; i < part.Length; i++) { part[i] = ring[(from + i) % ring.Length]; }
                return part;
            }
        }

        public override int Read(byte[] to, int offset, int count)
        {
            lock (gate)
            {
                while (written - taken < count && !closed) { Monitor.Wait(gate, 200); }
                if (closed) { return 0; }
                for (int i = 0; i < count; i++) { to[offset + i] = ring[(taken + i) % ring.Length]; }
                taken += count;
                return count;
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (!closed) { silence.Stop(); }
            closed = true;
            lock (gate) { Monitor.PulseAll(gate); }
            base.Dispose(disposing);
        }

        static void Check(int result) { if (result < 0) { Marshal.ThrowExceptionForHR(result, new IntPtr(-1)); } }

        public override bool CanRead { get { return true; } }
        public override bool CanSeek { get { return false; } }
        public override bool CanWrite { get { return false; } }
        public override long Length { get { return -1; } }
        public override long Position { get { return 0; } set { } }
        public override long Seek(long offset, SeekOrigin origin) { return 0; }
        public override void SetLength(long value) { }
        public override void Flush() { }
        public override void Write(byte[] buffer, int offset, int count) { throw new NotSupportedException(); }

        // ---- the Windows interfaces it is made of
        [ComVisible(true)]
        public sealed class Buffer : IMediaBuffer, IDisposable
        {
            public readonly IntPtr Data;
            public int Length;
            readonly int size;
            public Buffer(int size) { this.size = size; Data = Marshal.AllocCoTaskMem(size); }
            public int SetLength(int length) { Length = length; return 0; }
            public int GetMaxLength(out int length) { length = size; return 0; }
            public int GetBufferAndLength(IntPtr data, IntPtr length)
            {
                if (data != IntPtr.Zero) { Marshal.WriteIntPtr(data, Data); }
                if (length != IntPtr.Zero) { Marshal.WriteInt32(length, Length); }
                return 0;
            }
            public void Dispose() { Marshal.FreeCoTaskMem(Data); }
        }

        [ComImport, Guid("59EFF8B9-938C-4A26-82F2-95CB84CDC837"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        public interface IMediaBuffer
        {
            [PreserveSig] int SetLength(int length);
            [PreserveSig] int GetMaxLength(out int length);
            [PreserveSig] int GetBufferAndLength(IntPtr data, IntPtr length);
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct OutputBuffer
        {
            public IntPtr Data;   // an IMediaBuffer
            public int Status;
            public long Time, Duration;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct MediaType
        {
            public Guid Major, Sub;
            public int FixedSize, Compressed, SampleSize;
            public Guid Format;
            public IntPtr Unknown;
            public int FormatSize;
            public IntPtr FormatData;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct PropertyKey { public Guid Set; public int Id; }

        [StructLayout(LayoutKind.Explicit, Size = 24)]
        public struct Variant
        {
            [FieldOffset(0)] public short Type;
            [FieldOffset(8)] public int Number;
        }

        [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        public interface IPropertyStore
        {
            void GetCount(out int count);
            void GetAt(int index, out PropertyKey key);
            void GetValue(ref PropertyKey key, out Variant value);
            void SetValue(ref PropertyKey key, ref Variant value);
            void Commit();
        }

        // Only the calls we make have their real parameters; the rest just hold their place in the list.
        [ComImport, Guid("D8AD0F58-5494-4102-97C5-EC798E59BCF4"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        public interface IMediaObject
        {
            void GetStreamCount(); void GetInputStreamInfo(); void GetOutputStreamInfo(); void GetInputType(); void GetOutputType();
            void SetInputType();
            [PreserveSig] int SetOutputType(int stream, ref MediaType type, int flags);
            void GetInputCurrentType(); void GetOutputCurrentType(); void GetInputSizeInfo(); void GetOutputSizeInfo();
            void GetInputMaxLatency(); void SetInputMaxLatency(); void Flush(); void Discontinuity();
            [PreserveSig] int AllocateStreamingResources();
            [PreserveSig] int FreeStreamingResources();
            void GetInputStatus(); void ProcessInput();
            [PreserveSig] int ProcessOutput(int flags, int count, ref OutputBuffer buffers, out int status);
        }
    }
}
