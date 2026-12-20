package io.github.yumistra.betteranimations

import android.graphics.Rect
import android.view.View
import java.lang.reflect.Field
import java.lang.reflect.Method
import java.lang.reflect.Modifier

/**
 * Finds the app's RecyclerView by shape rather than by name.
 *
 * Depending on the version, Discord minifies even androidx internals (352.7: getChildViewHolder → M, ViewHolder → k3.k1 …).
 * The RecyclerView class name and Android framework methods (onLayout etc.) survive, so the rest is chosen by parameter/return types:
 *  - ViewHolder: among X in (View) → X methods, the abstract class with a View field (itemView)
 *  - A row's ViewHolder: (View) → ViewHolder (the static one, if any)
 *  - Adapter position: (ViewHolder) → int  (getAdapterPositionInRecyclerView; -1 for removed rows)
 *  - Decoration insets: (View) → Rect  (getItemDecorInsetsForChild)
 *  - Item id: the only long field on ViewHolder (mItemId)
 * Anything not found is null, and only the features using it are disabled.
 */
internal class Recycler(cl: ClassLoader) {
    val rv: Class<*> = cl.loadClass(NAME)
    val holderClass: Class<*>?
    private val holderOf: Method?
    private val adapterPos: Method?
    private val itemIdField: Field?
    val decorInsets: Method?
    private val scrollState: Method?

    init {
        val methods = rv.declaredMethods
        val view = View::class.java
        fun oneView(m: Method) = m.parameterTypes.size == 1 && m.parameterTypes[0] == view
        holderClass = methods.filter(::oneView).map { it.returnType }.firstOrNull { t ->
            !t.isPrimitive && t != view && t != Rect::class.java && !view.isAssignableFrom(t) &&
                Modifier.isAbstract(t.modifiers) && !t.isInterface &&
                t.declaredFields.any { f -> f.type == view && !Modifier.isStatic(f.modifiers) }
        }
        holderOf = holderClass?.let { h ->
            methods.filter { oneView(it) && it.returnType == h }.minByOrNull { if (Modifier.isStatic(it.modifiers)) 0 else 1 }
        }?.apply { isAccessible = true }
        adapterPos = holderClass?.let { h ->
            methods.firstOrNull { !Modifier.isStatic(it.modifiers) && it.parameterTypes.size == 1 && it.parameterTypes[0] == h && it.returnType == Int::class.javaPrimitiveType }
        }?.apply { isAccessible = true }
        itemIdField = holderClass?.declaredFields?.filter { !Modifier.isStatic(it.modifiers) && it.type == Long::class.javaPrimitiveType }
            ?.singleOrNull()?.apply { isAccessible = true }
        decorInsets = methods.firstOrNull { !Modifier.isStatic(it.modifiers) && oneView(it) && it.returnType == Rect::class.java }
            ?.apply { isAccessible = true }
        scrollState = try {
            rv.getMethod("getScrollState")
        } catch (e: Throwable) {
            null
        }
    }

    /** What was found (for logs) */
    fun describe() = "holder=${holderClass?.name} holderOf=${holderOf?.name} pos=${adapterPos?.name} id=${itemIdField?.name} decor=${decorInsets?.name}"

    fun holder(list: View, child: View): Any? = try {
        val m = holderOf
        when {
            m == null -> null
            Modifier.isStatic(m.modifiers) -> m.invoke(null, child)
            else -> m.invoke(list, child)
        }
    } catch (e: Throwable) {
        null
    }

    /** Adapter position. -1 (not null) if removed (-1) or unknown; null if there's no way to look it up */
    fun adapterPosition(list: View, child: View): Int? {
        val m = adapterPos ?: return null
        val h = holder(list, child) ?: return null
        return try {
            m.invoke(list, h) as Int
        } catch (e: Throwable) {
            null
        }
    }

    val canTellRemoved get() = holderOf != null && adapterPos != null

    /** Whether a row detaching during layout is a "removed" item (rows scrolled out keep their position) */
    fun isRemoved(list: View, child: View): Boolean = adapterPosition(list, child) == -1

    fun itemId(list: View, child: View): Long? {
        val f = itemIdField ?: return null
        val h = holder(list, child) ?: return null
        return try {
            f.getLong(h)
        } catch (e: Throwable) {
            null
        }
    }

    fun scrollState(list: View): Int = try {
        scrollState?.invoke(list) as? Int ?: 0
    } catch (e: Throwable) {
        0
    }

    companion object {
        const val NAME = "androidx.recyclerview.widget.RecyclerView"
    }
}

/**
 * Chat list class. Even if its name (ChatListView) is minified, the RN view manager (ChatListViewManager) keeps its name,
 * so we find it by the type of view that manager creates.
 */
internal fun findChatListClass(cl: ClassLoader): Class<*>? {
    try {
        val manager = cl.loadClass("com.discord.chat.presentation.list.ChatListViewManager")
        manager.declaredMethods
            .filter { it.name == "createViewInstance" && it.returnType != View::class.java && View::class.java.isAssignableFrom(it.returnType) }
            .map { it.returnType }
            .firstOrNull()
            ?.let { return it }
    } catch (e: Throwable) {
    }
    return try {
        cl.loadClass("com.discord.chat.presentation.list.ChatListView")
    } catch (e: Throwable) {
        null
    }
}
