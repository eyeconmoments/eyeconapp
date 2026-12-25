// Google's live speech recognition (Gemini Transcribe Live): one connection stays open, so an answer comes back a
// moment after a phrase ends instead of after a whole new request. It writes down words; Listener.cs finds the command.
// https://ai.google.dev/gemini-api/docs/live-api/live-transcribe
using System;
using System.Collections.Generic;
using System.IO;
using System.Net.WebSockets;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace EyeconVoice
{
    // Sound that is still coming in. Positions count bytes from when it was opened.
    public interface ISoundSource
    {
        long Written { get; }
        bool Closed { get; }
        byte[] Copy(long from, long to);
    }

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
        // Google answers each phrase once, in order. A phrase can be acted on before its final answer arrives, so
        // count them, or that answer would be taken for the next phrase's.
        int begun, answered;
        string final, interim = "";
        bool answerSeen, set, broken;
        long sent;   // bytes of this phrase

        // The words so far, for the captions. Called on a background thread.
        public Action<string> Hearing = text => { };

        // The last few kinds of message, for the installer's check.
        readonly Queue<string> kinds = new Queue<string>();
        public string Kinds { get { lock (gate) { return string.Join(" ", kinds); } } }

        // Why the last one failed, for the installer's check and the log.
        public static string Trouble = "";

        public bool Usable { get { lock (gate) { return !broken && DateTime.Now - opened < Lifetime; } } }

        // Now and then the model writes something of its own instead of what it heard: headings, lists, whole paragraphs.
        // Nobody speaks asterisks, or that many words in the time.
        public const string MadeUpText = "it wrote something nobody said";
        public static bool MadeUp(string words, double seconds)
        {
            return Regex.IsMatch(words, "[*#`|{}\u2022]") || Regex.Matches(words, "\\w+").Count > 5 + 6 * seconds;
        }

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
                    if (ear.set && !ear.broken) { Trouble = ""; return ear; }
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
            lock (gate)
            {
                // Google drops the final answer to one phrase if the next begins first, which would upset the counting.
                var until = DateTime.Now.AddMilliseconds(1500);
                while (answered < begun && !broken && DateTime.Now < until) { Monitor.Wait(gate, 50); }
                if (answered < begun && !broken) { Trouble = "no final answer"; broken = true; }
                begun++;
                final = null; interim = ""; sent = 0;
            }
            Send(Input("activityStart", new Dictionary<string, object>()));
        }

        public void Sound(byte[] pcm, int start, int count)
        {
            lock (gate) { sent += count; }
            for (int i = start; i < start + count; i += ChunkBytes)
            {
                Send(Input("audio", Assistant.Map("mimeType", "audio/pcm;rate=16000", "data", Convert.ToBase64String(pcm, i, Math.Min(ChunkBytes, start + count - i)))));
            }
        }

        // What was said, or null if no answer came. After that it is no use any more: a late answer would be taken
        // for the next phrase's.
        // enough: whether the words so far will do, before Google is sure that they are final.
        // quietMs: with no words at all after this long it was a noise, which Google never answers. That gives "".
        public string End(int ms, int quietMs, Func<string, bool> enough)
        {
            Send(Input("activityEnd", new Dictionary<string, object>()));
            DateTime until = DateTime.Now.AddMilliseconds(ms), quiet = DateTime.Now.AddMilliseconds(quietMs);
            lock (gate)
            {
                while (final == null && !broken && DateTime.Now < until)
                {
                    if (interim.Length > 0 && enough(interim)) { return interim; }
                    // Should an answer come after all, it mustn't land on the next phrase, so that gets a new line.
                    if (interim.Length == 0 && DateTime.Now > quiet) { broken = true; return ""; }
                    Monitor.Wait(gate, 50);
                }
                if (final == null) { if (!broken) { Trouble = "no answer in time"; } broken = true; }
                return final;
            }
        }

        // Sends a phrase while it is being spoken: from a place in the sound until `end` says where it stopped (-1
        // until then). Null if there was no answer.
        public string Follow(ISoundSource source, long from, Func<long> end, int ms, Func<string, bool> enough)
        {
            Begin();
            long start = from;
            while (true)
            {
                long stop = end(), upTo = stop < 0 ? source.Written : Math.Min(stop, source.Written);
                if (upTo > from)
                {
                    var part = source.Copy(from, upTo);
                    Sound(part, 0, part.Length);
                    from = upTo;
                }
                if (stop >= 0 && from >= stop) { return End(ms, 1000, enough); }
                // A phrase that never ends is a conversation, or music.
                if (source.Closed || !Usable || from - start > 15 * 32000) { Break("given up on"); return null; }
                Thread.Sleep(30);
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
            string soFar = null;
            lock (gate)
            {
                if (reply.ContainsKey("setupComplete")) { set = true; }
                var content = Part(reply, "serverContent");
                foreach (string kind in content != null ? content.Keys : reply.Keys) { kinds.Enqueue(kind); if (kinds.Count > 12) { kinds.Dequeue(); } }
                string words = Text(content, "inputTranscription"), guess = Text(content, "interimInputTranscription");
                // It tends to carry on like that, so the line is dropped, and the phrase is listened to again another way.
                if (answered == begun - 1 && MadeUp(words ?? guess ?? "", sent / 32000.0)) { Trouble = MadeUpText; broken = true; }
                else if (words != null) { Answer(words); answerSeen = true; }
                else if (guess != null && answered == begun - 1) { interim = soFar = guess; }
                if (content != null && content.ContainsKey("turnComplete"))
                {
                    if (!answerSeen) { Answer(""); }   // a cough: nothing was written down
                    answerSeen = false;
                }
                Monitor.PulseAll(gate);
            }
            if (soFar != null) { Hearing(soFar); }
        }

        void Answer(string words)
        {
            if (answered >= begun) { return; }
            answered++;
            if (answered == begun) { final = words; }
        }

        static string Text(Dictionary<string, object> content, string name)
        {
            var part = Part(content, name);
            return part != null && part.ContainsKey("text") ? Convert.ToString(part["text"]).Trim() : null;
        }

        static Dictionary<string, object> Part(Dictionary<string, object> map, string name)
        {
            return map != null && map.ContainsKey(name) ? map[name] as Dictionary<string, object> : null;
        }

        public void Dispose()
        {
            lock (gate) { broken = true; }   // on purpose, so no trouble to report
            closing.Cancel();
            socket.Dispose();
        }
    }
}
