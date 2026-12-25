// Google's live speech recognition (Gemini Transcribe Live): one connection stays open, so an answer comes back a
// moment after a phrase ends instead of after a whole new request. It writes down words; Listener.cs finds the command.
// https://ai.google.dev/gemini-api/docs/live-api/live-transcribe
using System;
using System.Collections.Generic;
using System.IO;
using System.Net.WebSockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace EyeconVoice
{
    public sealed class LiveEar : IDisposable
    {
        const string Model = "gemini-transcribe-live-1";
        public static string Server = "wss://generativelanguage.googleapis.com";   // changed only by the tests
        const int ChunkBytes = 3200;   // a tenth of a second
        static readonly TimeSpan Lifetime = TimeSpan.FromMinutes(8);   // Google closes them at ten

        readonly ClientWebSocket socket = new ClientWebSocket();
        readonly CancellationTokenSource closing = new CancellationTokenSource();
        readonly DateTime opened = DateTime.Now;
        readonly object gate = new object();
        string final;
        bool set, broken;

        // Why the last one failed, for the installer's check and the log.
        public static string Trouble = "";

        public bool Usable { get { lock (gate) { return !broken && DateTime.Now - opened < Lifetime; } } }

        // words: what to expect, a hundred at most. Throws nothing: null if it can't connect.
        public static LiveEar Open(string key, string[] words, int ms)
        {
            var ear = new LiveEar();
            try
            {
                ear.socket.Options.SetRequestHeader("x-goog-api-key", key);
                using (var limit = new CancellationTokenSource(ms))
                {
                    ear.socket.ConnectAsync(new Uri(Server + "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"), limit.Token).Wait();
                }
                Task.Run(() => ear.Receive());
                ear.Send(Assistant.Map("setup", Assistant.Map(
                    "model", "models/" + Model,
                    "generationConfig", Assistant.Map("responseModalities", new[] { "TEXT" }),
                    "realtimeInputConfig", Assistant.Map("automaticActivityDetection", Assistant.Map("disabled", true)),
                    "inputAudioTranscription", Assistant.Map("languageCodes", new[] { "en-GB" }, "customVocabulary", words))));
                lock (ear.gate)
                {
                    var until = DateTime.Now.AddMilliseconds(ms);
                    while (!ear.set && !ear.broken && DateTime.Now < until) { Monitor.Wait(ear.gate, 50); }
                    if (ear.set && !ear.broken) { return ear; }
                    if (!ear.broken) { Trouble = "it never got going"; }
                }
            }
            catch (AggregateException e) { Trouble = e.GetBaseException().Message; }
            ear.Dispose();
            return null;
        }

        // A phrase is Begin, Sound as often as you like, then End.
        public void Begin()
        {
            lock (gate) { final = null; }
            Send(Input("activityStart", new Dictionary<string, object>()));
        }

        public void Sound(byte[] pcm, int start, int count)
        {
            for (int i = start; i < start + count; i += ChunkBytes)
            {
                Send(Input("audio", Assistant.Map("mimeType", "audio/pcm;rate=16000", "data", Convert.ToBase64String(pcm, i, Math.Min(ChunkBytes, start + count - i)))));
            }
        }

        // What was said, or null if no answer came. After that it is no use any more: a late answer would be taken
        // for the next phrase's.
        public string End(int ms)
        {
            Send(Input("activityEnd", new Dictionary<string, object>()));
            var until = DateTime.Now.AddMilliseconds(ms);
            lock (gate)
            {
                while (final == null && !broken && DateTime.Now < until) { Monitor.Wait(gate, 50); }
                if (final == null) { if (!broken) { Trouble = "no answer in time"; } broken = true; }
                return final;
            }
        }

        static Dictionary<string, object> Input(string name, object value) { return Assistant.Map("realtimeInput", Assistant.Map(name, value)); }

        void Send(object message)
        {
            var bytes = Encoding.UTF8.GetBytes(Assistant.Json().Serialize(message));
            try { socket.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, closing.Token).Wait(); }
            catch (Exception e) { Break(e.GetBaseException().Message); }   // closed under us, one way or another
        }

        void Break(string why)
        {
            lock (gate)
            {
                if (!broken) { Trouble = why; }
                broken = true;
                Monitor.PulseAll(gate);
            }
        }

        void Receive()
        {
            var part = new ArraySegment<byte>(new byte[16384]);
            try
            {
                while (true)
                {
                    using (var whole = new MemoryStream())
                    {
                        WebSocketReceiveResult got;
                        do
                        {
                            got = socket.ReceiveAsync(part, closing.Token).Result;
                            whole.Write(part.Array, 0, got.Count);
                        }
                        while (!got.EndOfMessage);
                        if (got.MessageType == WebSocketMessageType.Close) { Break("closed: " + socket.CloseStatusDescription); return; }
                        Take(Encoding.UTF8.GetString(whole.ToArray()));
                    }
                }
            }
            catch (Exception e) { Break(e.GetBaseException().Message); }
        }

        void Take(string message)
        {
            var reply = Assistant.Read(message);
            lock (gate)
            {
                if (reply.ContainsKey("setupComplete")) { set = true; }
                var content = Part(reply, "serverContent");
                var heard = Part(content, "inputTranscription");
                if (heard != null && heard.ContainsKey("text")) { final = Convert.ToString(heard["text"]).Trim(); }
                // A cough: the turn is over and nothing was written down.
                else if (content != null && content.ContainsKey("turnComplete") && final == null) { final = ""; }
                Monitor.PulseAll(gate);
            }
        }

        static Dictionary<string, object> Part(Dictionary<string, object> map, string name)
        {
            return map != null && map.ContainsKey(name) ? map[name] as Dictionary<string, object> : null;
        }

        public void Dispose()
        {
            closing.Cancel();
            socket.Dispose();
        }
    }
}
