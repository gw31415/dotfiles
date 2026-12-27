local kraken = "coreaudio:AppleUSBAudioEngine:Razer:Razer Kraken X USB:00000000:"
local micID = kraken .. "1"
-- 通話プリセットで公開する仮想デバイス。virtual.toml と名前を重複させない。
-- mix は音声の送り先。追加時は別のキーで name と channels (1〜16) を指定する。
local virtualDevices = {
    mix = { name = "AU WET", channels = 2 },
}
local mixName = virtualDevices.mix.name

local function physical(ctx, id)
    local d = ctx:device(id)
    if id == ctx.system.input or id == ctx.system.output then
        return d and not d.unavailable and ctx:device(d.resolvedId) or nil
    end
    return d
end

local function selectable(d)
    local uid = d.uid or d.id:gsub("^coreaudio:", "")
    return uid ~= "Koe_UID" and not uid:match("^dev%.amas%.audiorouter%.")
end

local function source(d)
    return selectable(d) and (d.maxInputChannels or 0) >= 1
end

local function safe(d)
    return selectable(d) and d.safeMonitor == true and (d.maxOutputChannels or 0) >= 1
end

local function monitor(ctx)
    local phones = physical(ctx, ctx.system.output)
    if not phones then return nil, "headphones_missing" end
    if not safe(phones) then return nil, phones.monitorReason or "headphones_unconfirmed" end
    return ctx:device(ctx.system.output)
end

local function micReady(ctx, p)
    local mic = physical(ctx, p.input_device)
    return mic and source(mic)
end

local function koeReady(ctx)
    local koe = ctx:device("coreaudio:Koe_UID")
    return koe and (koe.maxInputChannels or 0) >= 1 and (koe.maxOutputChannels or 0) >= 1
end

return {
    version = 1,
    title = "通話",
    params = function(ctx)
        local fields = {
            input_device = {
                type = "device", label = "マイク", direction = "input", order = -2,
                default = micID, accept = function(d) return d.id ~= ctx.system.input and source(d) end,
            },
            apps = {
                label = "音声を共有するアプリ", type = "multiselect", default = {},
                options = ctx.applications,
            },
            pitch = {
                label = "Pitch", group = "声質", order = 1, widget = "knob", visible = false,
                type = "number", unit = "st", min = -12, max = 12, step = 0.1, default = 0,
            },
            formant = {
                label = "Formant", group = "声質", order = 2, widget = "knob", visible = false,
                type = "number", unit = "st", min = -12, max = 12, step = 0.1, default = 0,
            },
            send_db = {
                label = "入力ゲイン", visible = false, type = "number", unit = "dB",
                min = -60, max = 20, step = 0.5, default = 0,
            },
            send_mute = { label = "入力をミュート", type = "boolean", default = false, visible = false },
            return_mute = { label = "出力をミュート", type = "boolean", default = false, visible = false },
            monitor_db = {
                label = "出力ゲイン", visible = false, type = "number", unit = "dB",
                min = -60, max = 20, step = 0.5, default = 0,
            },
        }
        local function mix(id, gain)
            fields[id .. "_db"] = {
                label = "ゲイン", visible = false, type = "number", unit = "dB",
                min = -60, max = 20, step = 0.5, default = gain,
            }
            fields[id .. "_mute"] = { label = "ミュート", type = "boolean", default = false, visible = false }
        end
        mix("pc_mix", 0)
        mix("voice_mix", 0)
        fields.voice_solo_db = table.clone(fields.voice_mix_db)
        fields.voice_solo_db.default = 0
        return fields
    end,
    form = function(ctx, p)
        local output, reason = monitor(ctx)
        local inputMessage
        if not micReady(ctx, p) then
            inputMessage = physical(ctx, p.input_device) and "入力にはマイクを選択してください" or "マイクが未接続です"
        elseif not output then
            inputMessage = reason == "headphones_missing" and "Macの出力機器が未接続です"
                or "自分の声を聞くには、Macの出力にイヤホンかヘッドホンを選択してください"
        end
        local hint
        local current = physical(ctx, ctx.system.input)
        if not koeReady(ctx) then
            hint = "Koe が見つかりません"
        elseif not current or current.name ~= mixName or selectable(current) then
            hint = "Macの「サウンド」＞「入力」で「" .. mixName .. "」を選択"
        end
        return {
            input_device = { reason = inputMessage },
            apps = { reason = hint },
            return_mute = { enabled = output ~= nil, reason = reason },
            monitor_db = { enabled = output ~= nil, reason = reason },
        }
    end,
    build = function(ctx, p)
        local g = ctx:graph({ sample_rate = 48000, buffer = 15 })
        -- ドライバーやマイクの検出前でも、公開予定の一覧をグラフに残す。
        local endpoints = {}
        for key, spec in pairs(virtualDevices) do
            endpoints[key] = g:virtual(spec.name, spec.channels)
        end
        local mix = endpoints.mix
        g.devices = {{ name = mix, device = mix, limiter = true }}
        local centered, stereo = {{1, 1}, {1, 2}}, {{1, 1}, {2, 2}}
        if #p.apps > 0 then
            local apps = g:bind("apps")
            -- AudioRouter 0.6.0 では従来のアプリ選択を使う。
            local source = g.source and g:source("dev.amas.appcapture/selected", apps) or g:application(apps)
            g:route("pc_mix", source, mix, {
                channels = stereo, gain_db = g:bind("pc_mix_db"), mute = g:bind("pc_mix_mute"),
            })
        end
        if not micReady(ctx, p) then
            g:inactive("send","input_missing")
            return g
        end
        local output, reason = monitor(ctx)
        if not koeReady(ctx) then
            g:inactive("send", "processor_missing")
            return g
        end
        local fx = g:processor("voice_fx", {
            device = "Koe", uid = "Koe_UID",
            monitor = output and "auto" or "off",
            params = { pitch = g:bind("pitch"), formant = g:bind("formant") },
        })
        g:route("send", ctx:input("headset_mic", p.input_device), fx.playback, {
            channels = {{1, 1}}, gain_db = g:bind("send_db"), mute = g:bind("send_mute"),
        })
        g:route("voice_mix", fx.capture, mix, {
            channels = centered, gain_db = g:bind(#p.apps > 0 and "voice_mix_db" or "voice_solo_db"),
            mute = g:bind("voice_mix_mute"),
        })
        if not output then
            g:inactive("return", reason)
            return g
        end
        g:route("return", fx.capture, ctx.system.output, {
            channels = output.maxOutputChannels >= 2 and centered or {{1, 1}},
            gain_db = g:bind("monitor_db"), mute = g:bind("return_mute"),
        })
        return g
    end,
}
